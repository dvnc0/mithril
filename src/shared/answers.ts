import { describeSubject } from './describe.ts'
import { ASKS } from './notice.ts'
import type { ApprovalSubject } from './policy.ts'

/** Without letters and digits that look alike. */
export const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
export const CODE_LENGTH = 6

export type RemoteAnswer = { approved: boolean; text: string | null }

/**
 * Finds answers such as “yes K7QF2M” in whatever a tool or site returned. Mithril reads its own messages
 * back too, so those must never match: they show a code in brackets, which no answer has. Replies that
 * `accept` turns down are passed over, so that a better one can follow.
 */
export function findAnswers(output: string, codes: string[], accept: (code: string, text: string) => string | null = (_code, text) => text): Map<string, RemoteAnswer> {
  const found = new Map<string, RemoteAnswer>()
  const known = new Set(codes)
  for (const text of textsIn(output)) {
    for (const [, word = '', list = ''] of text.matchAll(/(?<![\p{L}\p{N}])(yes|no)((?:[ \t]*[ \t,][ \t]*[a-z0-9]{6}(?![\p{L}\p{N}]))+)/giu)) {
      const approved = word.toLowerCase() === 'yes'
      for (const code of list.toUpperCase().split(/[ \t,]+/).filter((other) => known.has(other))) {
        // If both were written, no is the safe one.
        if (!approved || !found.has(code)) found.set(code, { approved, text: null })
      }
    }
    for (const match of text.matchAll(/(?<![\p{L}\p{N}])answer[ \t]+([a-z0-9]{6})[ \t:]+(\S[^]*)/giu)) {
      const code = (match[1] ?? '').toUpperCase()
      const before = found.get(code)
      // Someone may write yes to a question first, and then the answer.
      if (!known.has(code) || (before && !(before.approved && before.text === null))) continue
      const reply = accept(code, (match[2] ?? '').trim().slice(0, 5000))
      if (reply !== null) found.set(code, { approved: true, text: reply })
    }
  }
  return found
}

/** Every piece of text in JSON, in lines of JSON, or in plain lines. */
function textsIn(output: string): string[] {
  const whole = parse(output)
  if (whole !== undefined) return strings(whole)
  return output.split(/\r?\n/).flatMap((line) => {
    const value = parse(line)
    return value === undefined ? [line] : strings(value)
  })
}

function parse(text: string): unknown {
  if (!/^\s*[[{"]/.test(text)) return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

function strings(value: unknown): string[] {
  if (typeof value === 'string') {
    // Some tools put JSON inside a text.
    const inner = parse(value)
    return typeof inner === 'object' && inner !== null ? strings(inner) : [value]
  }
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(strings) : []
}

const MAX_ONE = 900
const MAX_ALL = 1400

/** Requests that are shown whole. The user cannot approve from elsewhere what the message cuts off. */
export function fitting<T extends { subject: ApprovalSubject }>(items: T[]): T[] {
  let left = MAX_ALL
  return items.filter(({ subject }) => {
    const { length } = `${ASKS[subject.kind]}${describeSubject(subject)}`
    if (length > MAX_ONE || length > left) return false
    left -= length + 10
    return true
  })
}

/** The code comes first, so that nothing a bot writes can pass for the request that a code belongs to. */
export function askWithCodes(asks: { subject: ApprovalSubject; code: string }[], others: number): string {
  const lines = asks.map(({ subject, code }) => `[${code}] ${ASKS[subject.kind]}${describeSubject(subject)}`)
  const hasQuestion = asks.some(({ subject }) => subject.kind === 'question')
  const hasChoices = asks.some(({ subject }) => subject.kind === 'question' && subject.choices.length > 0)
  const hasDecision = asks.some(({ subject }) => subject.kind !== 'question')
  return [
    [hasDecision && 'To decide, write yes or no, a space, and the code.', hasQuestion && 'To reply to a question, write the word answer, the code, and your reply.', hasChoices && 'Where choices are listed, reply with one of them.'].filter(Boolean).join(' '),
    ...lines,
    ...(others > 0 ? [`${others} more ${others === 1 ? 'request is' : 'requests are'} too long to show here. Open Mithril to see ${others === 1 ? 'it' : 'them'}.`] : []),
  ].join('\n')
}
