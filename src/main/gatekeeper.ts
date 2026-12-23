import type { Verdict } from '../egress/proxy.ts'
import type { BotConfig } from '../shared/bot.ts'
import type { AuditRecord } from '../shared/events.ts'
import { matchesHost } from '../shared/hosts.ts'
import type { Approval, ApprovalSubject } from '../shared/policy.ts'
import type { GateRequest, GateVerdict } from '../shared/worker.ts'
import type { Store } from './store.ts'

const MAX_PENDING = 20
const ASKING =
  'needs the user’s approval. The run is about to pause and ask. If your briefing then says it was approved, run the command again'

/** Applies one bot's policy during one run, asking the user where the policy says to. */
export class Gatekeeper {
  constructor(
    private readonly store: Store,
    private readonly runId: string,
    private readonly config: BotConfig,
    private readonly secretHosts: string[],
    private readonly onRequested: (approval: Approval, record: AuditRecord) => void,
  ) {}

  gate(request: GateRequest): GateVerdict {
    if (request.kind === 'model') return { verdict: this.hasPending() ? 'pause' : 'proceed' }
    const choice = request.name === 'shell' ? this.config.policy.shell : 'deny'
    if (choice === 'allow') return { verdict: 'proceed' }
    if (choice === 'deny') return { verdict: 'deny', reason: `This bot is not allowed to use ${request.name}.` }

    const { toolUseId, name, input } = request
    // Providers can reuse call ids, so the approval must also be for exactly this input.
    const approval = this.find((subject) => subject.kind === 'tool' && subject.toolUseId === toolUseId && sameJson(subject.input, input))
    if (approval?.status === 'approved') {
      this.store.setApprovalStatus(approval.id, 'used')
      return { verdict: 'proceed' }
    }
    if (approval?.status === 'denied') return { verdict: 'deny', reason: 'The user denied this command. Do not retry it.' }
    if (!approval) this.request({ kind: 'tool', toolUseId, name, input })
    return { verdict: 'pause' }
  }

  network(host: string): Verdict {
    if ([...this.config.network.allow, ...this.secretHosts].some((pattern) => matchesHost(pattern, host))) return { allow: true }
    const choice = this.config.policy['network.newDomain']
    if (choice === 'allow') return { allow: true }
    if (choice === 'deny') return { allow: false, reason: `${host} is not on this bot’s list of allowed sites` }
    return this.ask({ kind: 'network', host }, `access to ${host}`)
  }

  secret(name: string, host: string): Verdict {
    const choice = this.config.policy['secrets.use']
    if (choice === 'allow') return { allow: true }
    if (choice === 'deny') return { allow: false, reason: `this bot is not allowed to use secrets` }
    return this.ask({ kind: 'secret', name, host }, `using ${name} with ${host}`)
  }

  hasPending(): boolean {
    return this.store.runApprovals(this.runId).some(({ status }) => status === 'pending')
  }

  private ask(subject: ApprovalSubject, what: string): Verdict {
    const status = this.find((other) => sameJson(other, subject))?.status
    if (status === 'approved') return { allow: true }
    if (status === 'denied') return { allow: false, reason: `the user denied ${what}` }
    if (!status) {
      if (this.store.runApprovals(this.runId).filter((other) => other.status === 'pending').length >= MAX_PENDING) {
        return { allow: false, reason: 'too many approvals are already waiting' }
      }
      this.request(subject)
    }
    return { allow: false, reason: `${what} ${ASKING}` }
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

/** Compares JSON values regardless of object key order. */
function sameJson(a: unknown, b: unknown): boolean {
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return a === b
  const left = Object.entries(a)
  const right = new Map(Object.entries(b))
  return Array.isArray(a) === Array.isArray(b) && left.length === right.size && left.every(([key, value]) => right.has(key) && sameJson(value, right.get(key)))
}
