import type { Verdict } from '../egress/proxy.ts'
import type { BotConfig } from '../shared/bot.ts'
import type { Always } from '../shared/always.ts'
import { commandProblem, isStanding, readProblem } from '../shared/commands.ts'
import type { AuditRecord } from '../shared/events.ts'
import { matchesHost, normalizeHost } from '../shared/hosts.ts'
import { isMcpToolId } from '../shared/mcp.ts'
import { TOOL_NAMES, type Approval, type ApprovalSubject, type ToolName } from '../shared/policy.ts'
import type { GateRequest, GateVerdict } from '../shared/worker.ts'
import type { Store } from './store.ts'

const MAX_PENDING = 20
const ASKING =
  'needs the user’s approval. The run is about to pause and ask. If your briefing then says it was approved, run the command again'

// The same for every site, so that many blocked sites make one short note.
const BLOCKED_PART =
  'not allowed sites. Most pages work without their ads and trackers. If content you need is missing, ask for the sites that matter in one request_sites call, then open the page again'

/** Applies one bot's policy during one run, asking the user where the policy says to. */
export class Gatekeeper {
  constructor(
    private readonly store: Store,
    private readonly runId: string,
    private readonly config: BotConfig,
    private readonly secretHosts: string[],
    private readonly onRequested: (approval: Approval, record: AuditRecord) => void,
    /** What needs no approval. Asked for each time, so that it counts at once when the user adds or removes something. */
    private readonly always: () => Always = () => config.always,
  ) {}

  /**
   * Workflow steps check their own commands, since only they know which part is the user's and which is data. They
   * give the command as `written`, or null for code.
   */
  gate(request: GateRequest, written?: string | null): GateVerdict {
    // Whatever is still pending by then no longer matters.
    if (request.kind === 'end') return { verdict: 'proceed' }
    if (request.kind === 'model') return { verdict: this.hasPending() ? 'pause' : 'proceed' }
    if (request.name === 'save_artifact') return this.reading(String(field(request.input, 'path'))) ?? { verdict: 'proceed' }
    if (request.name === 'memory' || request.name === 'give_result' || request.name === 'improve') return { verdict: 'proceed' }
    if (request.name === 'shell' && written === undefined) {
      const banned = this.command(String(field(request.input, 'command')))
      if (banned) return banned
    }
    if (request.name === 'request_sites') return this.requestSites(request.input)
    if (request.name === 'browser') {
      const page = this.browserPage(request.input)
      if (page) return page
    }
    const choice = isToolName(request.name)
      ? this.config.policy[request.name]
      : request.name === 'web_search' ? this.config.policy['web.search'] : isMcpToolId(request.name) ? this.config.policy['mcp.use'] : null
    // A name the model made up, which no rule is about.
    if (choice === null) return { verdict: 'deny', reason: `There is no tool called ${request.name}.`, isMinor: true }
    if (choice === 'allow' || (choice === 'ask' && this.isStanding(request.name, written === undefined ? String(field(request.input, 'command')) : written))) return { verdict: 'proceed' }
    if (choice === 'deny') return { verdict: 'deny', reason: `This bot is not allowed to use ${request.name}.` }

    const { toolUseId, name, input } = request
    // Providers can reuse call ids, so the approval must also be for exactly this input.
    const approval = this.find((subject) => subject.kind === 'tool' && subject.toolUseId === toolUseId && sameJson(subject.input, input))
    if (approval?.status === 'approved') {
      this.store.setApprovalStatus(approval.id, 'used')
      return { verdict: 'proceed' }
    }
    if (approval?.status === 'denied') return { verdict: 'deny', reason: 'The user denied this. Do not retry it.' }
    if (!approval) this.request({ kind: 'tool', toolUseId, name, input })
    return { verdict: 'pause' }
  }

  private isStanding(name: string, command: string | null): boolean {
    if (name === 'shell') return command !== null && isStanding(this.always().commands, command)
    return isMcpToolId(name) && this.always().tools.includes(name)
  }

  /** Applies the bot's command rules. Null means they have no objection. */
  command(text: string): Refusal | null {
    const reason = commandProblem(this.config.commands, text)
    return reason === null ? null : { verdict: 'deny', reason }
  }

  /** The same for reading a file without a command. */
  reading(path: string): Refusal | null {
    const reason = readProblem(this.config.commands, path)
    return reason === null ? null : { verdict: 'deny', reason }
  }

  network(host: string, quiet = false): Verdict {
    if ([...this.config.network.allow, ...this.secretHosts].some((pattern) => matchesHost(pattern, host))) return { allow: true }
    const choice = this.config.policy['network.newDomain']
    if (choice === 'allow') return { allow: true }
    if (choice === 'deny') return { allow: false, reason: `${host} is not on this bot’s list of allowed sites` }
    if (quiet && this.config.policy['network.pageContent'] === 'allow') return this.settled({ kind: 'network', host }) ?? { allow: true }
    if (quiet) return this.settled({ kind: 'network', host }) ?? { allow: false, reason: BLOCKED_PART }
    return this.ask({ kind: 'network', host }, `access to ${host}`)
  }

  /**
   * The user's answer to an approval or question step. Each answer counts once, since a loop can come
   * back to the step.
   */
  step(kind: 'step' | 'question', stepId: string, message: string, choices: string[] = []): { status: 'approved' | 'denied' | 'pending'; answer: string } {
    const approval = this.find((subject) => subject.kind === kind && subject.stepId === stepId)
    if (!approval) this.request(kind === 'question' ? { kind, stepId, message, choices } : { kind, stepId, message })
    if (approval?.status !== 'approved' && approval?.status !== 'denied') return { status: 'pending', answer: '' }
    this.store.setApprovalStatus(approval.id, 'used')
    return { status: approval.status, answer: approval.answer ?? '' }
  }

  secret(name: string, host: string): Verdict {
    const choice = this.config.policy['secrets.use']
    if (choice === 'allow') return { allow: true }
    if (choice === 'deny') return { allow: false, reason: `this bot is not allowed to use secrets` }
    if (this.always().secrets.includes(name)) return { allow: true }
    return this.ask({ kind: 'secret', name, host }, `using ${name} with ${host}`)
  }

  hasPending(): boolean {
    return this.store.runApprovals(this.runId).some(({ status }) => status === 'pending')
  }

  private ask(subject: ApprovalSubject, what: string): Verdict {
    const settled = this.settled(subject)
    if (settled) return settled
    if (!this.find((other) => sameJson(other, subject))) {
      if (this.store.runApprovals(this.runId).filter((other) => other.status === 'pending').length >= MAX_PENDING) {
        return { allow: false, reason: 'too many approvals are already waiting', undecided: true }
      }
      this.request(subject)
    }
    return { allow: false, reason: `${what} ${ASKING}`, undecided: true }
  }

  /** The user's decision, or null when there is none yet. */
  private settled(subject: ApprovalSubject): Verdict | null {
    const status = this.find((other) => sameJson(other, subject))?.status
    if (status === 'approved') return { allow: true }
    if (status !== 'denied') return null
    const what = subject.kind === 'network' ? `access to ${subject.host}` : 'this'
    return { allow: false, reason: `the user denied ${what}` }
  }

  /** Asks about a page before the browser opens it, so nothing has to be retried afterwards. */
  private browserPage(input: unknown): GateVerdict | null {
    if (field(input, 'action') !== 'open') return null
    const url = URL.parse(String(field(input, 'url')))
    if (!url) return { verdict: 'deny', reason: 'Give a full address, like https://example.com', isMinor: true }
    if (url.protocol === 'file:') return this.reading(decodePath(url.pathname))
    if (['localhost', '127.0.0.1'].includes(url.hostname)) return null
    const host = normalizeHost(url.hostname)
    if (!host || !['http:', 'https:'].includes(url.protocol)) return { verdict: 'deny', reason: 'Only http and https pages on public sites can be opened.', isMinor: true }
    const verdict = this.network(host)
    if (verdict.allow) return null
    return this.isPending(host) ? { verdict: 'pause' } : { verdict: 'deny', reason: `Not opened: ${verdict.reason}.`, isMinor: true }
  }

  private requestSites(input: unknown): GateVerdict {
    const requested = field(input, 'hosts')
    const names = Array.isArray(requested) ? requested.map(String) : []
    const lines = names.map((name) => {
      const host = normalizeHost(name)
      if (!host) return `${name}: not a valid site name`
      const verdict = this.network(host)
      return verdict.allow ? `${host}: allowed` : `${host}: ${verdict.reason}`
    })
    const waiting = names.some((name) => this.isPending(normalizeHost(name)))
    return waiting ? { verdict: 'pause' } : { verdict: 'proceed', note: lines.join('\n') }
  }

  isPending(host: string | null): boolean {
    return this.find((subject) => subject.kind === 'network' && subject.host === host)?.status === 'pending'
  }

  private find(matches: (subject: ApprovalSubject) => boolean): Approval | undefined {
    return this.store.runApprovals(this.runId).find(({ status, subject }) => status !== 'used' && status !== 'cancelled' && matches(subject))
  }

  private request(subject: ApprovalSubject): void {
    const { approval, record } = this.store.transaction(() => {
      const created = this.store.createApproval(this.runId, subject)
      return { approval: created, record: this.store.append(this.runId, { type: 'approval.requested', approvalId: created.id, subject }) }
    })
    this.onRequested(approval, record)
  }
}

type Refusal = Extract<GateVerdict, { verdict: 'deny' }>

const isToolName = (name: string): name is ToolName => TOOL_NAMES.some((known) => known === name)

function decodePath(path: string): string {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

function field(input: unknown, name: string): unknown {
  return typeof input === 'object' && input !== null ? (input as Record<string, unknown>)[name] : undefined
}

/** Compares JSON values regardless of object key order. */
function sameJson(a: unknown, b: unknown): boolean {
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return a === b
  const left = Object.entries(a)
  const right = new Map(Object.entries(b))
  return Array.isArray(a) === Array.isArray(b) && left.length === right.size && left.every(([key, value]) => right.has(key) && sameJson(value, right.get(key)))
}
