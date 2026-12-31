import type { AuditEvent, Run } from './events.ts'
import type { Approval } from './policy.ts'

/** Where a run stands, for programs that started it and want to know what came of it. */
export type RunReport = {
  run: Run
  /** What the run produced so far: an agent's last message, or the output of a workflow's last step. */
  answer: string
  /** Decisions the run needs before it can go on, including those of bots it handed work to. */
  approvals: Approval[]
  files: { name: string; hash: string; size: number }[]
  /** Sites the bot could not reach. */
  blockedSites: string[]
  tokens: number
  /** Dollars. Null when some price is unknown. */
  costUsd: number | null
}

export function answerOf(all: AuditEvent[]): string {
  // What the model says when it checks a test is not the bot's answer.
  const judging = all.findIndex(({ type }) => type === 'test.judging')
  const events = judging < 0 ? all : all.slice(0, judging)
  const last = events.findLast((event) => (event.type === 'model.result' && event.purpose === 'work' && event.text !== '') || (event.type === 'step.finished' && 'output' in event.values))
  if (last?.type === 'step.finished') return last.values['output'] ?? ''
  return last?.type === 'model.result' ? last.text : ''
}

/** Whether the last step a run came to was one that ends it on purpose. */
export function endedOnPurpose(events: AuditEvent[]): boolean {
  const last = events.findLast(({ type }) => type === 'step.started' || type === 'run.reopened')
  return last?.type === 'step.started' && last.kind === 'stop'
}

/**
 * How many of the user's messages the bot has read. An agent step that starts over knows nothing of the try before,
 * so what it read then counts as unread again.
 */
export function messagesRead(events: AuditEvent[]): number {
  let read = 0
  let before = 0
  for (const event of events) {
    if (event.type === 'messages.read') read += event.count
    else if (event.type === 'step.started') before = read
    else if (event.type === 'step.retrying') read = before
  }
  return read
}

export const isOver = ({ status }: Run) => status !== 'running' && status !== 'waiting'

export function reportOn(run: Run, events: AuditEvent[], approvals: Approval[]): RunReport {
  const calls = events.filter((event) => event.type === 'model.result')
  const allowed = new Set(events.flatMap((event) => (event.type === 'network.request' && event.allowed ? [event.host] : [])))
  const blocked = events.flatMap((event) => (event.type === 'network.request' && !event.allowed && !allowed.has(event.host) ? [event.host] : []))
  return {
    run,
    answer: answerOf(events),
    approvals,
    files: events.flatMap((event) => (event.type === 'artifact.saved' ? [{ name: event.name, hash: event.hash, size: event.size }] : [])),
    blockedSites: [...new Set(blocked)],
    tokens: calls.reduce((sum, { usage }) => sum + (usage?.totalTokens ?? 0), 0),
    costUsd: calls.some(({ usage, costUsd }) => usage !== null && costUsd === null) ? null : calls.reduce((sum, { costUsd }) => sum + (costUsd ?? 0), 0),
  }
}

/** Tells a bot which files came with its task. */
export const withFiles = (task: string, paths: string[]) =>
  paths.length > 0 ? `${task}\n\nAttached files:\n${paths.map((path) => `- ${path}`).join('\n')}` : task
