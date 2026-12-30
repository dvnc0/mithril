import { z } from 'zod'
import { describeSubject } from './describe.ts'
import type { Run } from './events.ts'
import { fill, templateReferences } from './expression.ts'
import { ServerName } from './mcp.ts'
import type { ApprovalSubject } from './policy.ts'

export const NoticeKind = z.enum(['needs', 'failed', 'finished', 'message', 'idea'])
export type NoticeKind = z.infer<typeof NoticeKind>

export const NOTICE_KINDS: Record<NoticeKind, string> = {
  needs: 'A bot needs an answer from me',
  failed: 'A run fails, reaches a limit, or is missed',
  finished: 'A run finishes',
  message: 'A Message step asks to notify me',
  idea: 'A bot suggests an improvement',
}

/** What a template can refer to, besides `secrets.NAME` in a web request. */
export const NOTICE_FIELDS = ['message', 'title', 'details', 'bot', 'workspace'] as const
type NoticeField = (typeof NOTICE_FIELDS)[number]
export type Notice = Record<NoticeField, string>

const LOCAL = ['localhost', '127.0.0.1', '[::1]']
const Template = z.string().max(20_000)

export const ViaTool = z.strictObject({
  type: z.literal('tool'),
  connection: ServerName,
  tool: z.string().min(1, 'Choose a tool').max(200),
  input: z.record(z.string().max(200), Template),
})
export const ViaWeb = z.strictObject({
  type: z.literal('web'),
  method: z.enum(['GET', 'POST', 'PUT']),
  url: z.string().trim().max(4000),
  headers: z.record(z.string().regex(/^[\w-]{1,100}$/, 'Header names use letters, numbers and -'), Template),
  body: Template,
})
export const NoticeVia = z.discriminatedUnion('type', [ViaTool, ViaWeb])
export type NoticeVia = z.infer<typeof NoticeVia>

export const NoticeSettings = z
  .strictObject({
    on: z.array(NoticeKind).min(1, 'Choose at least one thing to hear about'),
    via: NoticeVia,
    /** Where to look for the user's answers. Null: they are given in Mithril only. */
    answers: NoticeVia.nullable().default(null),
  })
  .superRefine(({ on, via, answers }, context) => {
    const problem = viaProblem(via) ?? (answers && answersProblem(on, via, answers))
    if (problem) context.addIssue({ code: 'custom', path: ['via'], message: problem })
  })
/** How the bots of a workspace reach the user away from this computer. */
export type NoticeSettings = z.infer<typeof NoticeSettings>

function answersProblem(on: NoticeKind[], via: NoticeVia, answers: NoticeVia): string | null {
  if (!on.includes('needs')) return 'To answer from elsewhere, also choose to hear when a bot needs an answer'
  if (!templatesOf(via).flatMap(templateReferences).some((name) => name === 'message' || name === 'details')) return 'The text has to include {{message}} or {{details}}, which hold the codes for answering'
  if (templatesOf(answers).flatMap(templateReferences).some((name) => !name.startsWith('secrets.'))) return 'Looking for answers cannot use parts of a message'
  return viaProblem(answers)
}

const templatesOf = (via: NoticeVia) => (via.type === 'tool' ? Object.values(via.input) : [via.url, ...Object.values(via.headers), via.body])
export const secretsIn = (via: NoticeVia) => [...new Set(templatesOf(via).flatMap(templateReferences).flatMap((name) => (name.startsWith('secrets.') ? [name.slice(8)] : [])))]

export function viaProblem(via: NoticeVia): string | null {
  const unknown = templatesOf(via).flatMap(templateReferences).find((name) => !NOTICE_FIELDS.some((field) => field === name) && !(via.type === 'web' && name.startsWith('secrets.')))
  if (unknown?.startsWith('secrets.')) return 'A connection signs in by itself, so secrets cannot be used here'
  if (unknown) return `There is no {{${unknown}}}. You can use ${NOTICE_FIELDS.map((name) => `{{${name}}}`).join(', ')}`
  if (via.type === 'tool') return null
  // The site must be fixed, so that nothing a bot writes can choose where secrets go.
  const [one, two] = ['x', 'y'].map((value) => URL.parse(fill(via.url, () => value)))
  if (!one || !two) return 'Enter the full address, starting with https://'
  if (one.origin !== two.origin) return 'The site in the address cannot be a placeholder'
  if (one.username || one.password) return 'Put sign-in details in a header, as a secret'
  if (one.protocol !== 'https:' && !(one.protocol === 'http:' && LOCAL.includes(one.hostname))) return 'Use an https:// address (http:// is allowed for this computer only)'
  const open = Object.entries(via.headers).find(([name, value]) => /authorization|token|secret|key|password|cookie/i.test(name) && !value.includes('{{secrets.'))
  if (open) return `Save the value of ${open[0]} on the Secrets page, and write {{secrets.NAME}} here instead`
  if (via.method !== 'GET' && isJson(via.body)) {
    try {
      JSON.parse(fillJson(via.body, () => 'x'))
    } catch {
      return 'The body is not valid JSON. Put quotes around placeholders, like "{{message}}"'
    }
  }
  return null
}

export const isJson = (template: string) => /^\s*[{[]/.test(template) && !template.trimStart().startsWith('{{')
/** Fills in values inside quoted JSON text, where quotes and line breaks have to be escaped. */
export const fillJson = (template: string, valueOf: (name: string) => string) => fill(template, (name) => JSON.stringify(valueOf(name)).slice(1, -1))

export type WebRequest = { method: string; url: string; headers: Record<string, string>; body: string | null }

/** `secrets` holds real values. Only the main process may use this. */
export function webRequest(via: Extract<NoticeVia, { type: 'web' }>, notice: Notice, secrets: ReadonlyMap<string, string>): WebRequest {
  const value = (encode: (text: string) => string) => (name: string) => (name.startsWith('secrets.') ? (secrets.get(name.slice(8)) ?? '') : encode(notice[name as NoticeField]))
  const plain = value((text) => text)
  const url = fill(via.url, value(encodeURIComponent))
  if (URL.parse(url)?.origin !== URL.parse(fill(via.url, () => 'x'))?.origin) throw new Error('The secret changes which site the address leads to')
  // Headers carry one line of plain characters.
  const headers = Object.fromEntries(Object.entries(via.headers).map(([name, text]) => [name, fill(text, plain).replace(/[^\x20-\x7e]+/g, ' ').trim()]))
  if (via.method === 'GET' || via.body === '') return { method: via.method, url, headers, body: null }
  const json = isJson(via.body)
  const hasType = Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')
  return {
    method: via.method, url, body: json ? fillJson(via.body, plain) : fill(via.body, plain),
    headers: { ...(!hasType && { 'content-type': json ? 'application/json' : 'text/plain; charset=utf-8' }), ...headers },
  }
}

const MAX_DETAILS = 1500
const short = (text: string) => (text.length > MAX_DETAILS ? `${text.slice(0, MAX_DETAILS)}…` : text)

export function makeNotice(bot: string, workspace: string, title: string, details: string): Notice {
  const text = short(details.trim())
  return { bot, workspace, title, details: text, message: text ? `${title}\n${text}` : title }
}

export const ASKS: Record<ApprovalSubject['kind'], string> = { tool: 'Wants to run: ', network: 'Wants ', secret: 'Wants permission for ', step: '', question: '' }
export const describeAsks = (subjects: ApprovalSubject[]) => subjects.map((subject) => `${ASKS[subject.kind]}${describeSubject(subject)}`).join('\n')

/** An idea that reached its votes. It is decided in Mithril only, so the text says that and carries no code. */
export function ideaNotice(botName: string, title: string, why: string, votes: number): { title: string; details: string } {
  const voted = votes === 1 ? '1 run voted for it' : `${votes} runs voted for it`
  return {
    title: `${botName} suggests an improvement: ${title}`,
    details: `${why}\n\n${voted}. Accept or deny it in Mithril, or with the mithril command. This message cannot be answered.`,
  }
}

/** What an ended run is worth telling about, if anything. The user knows about runs they stopped. */
export function endOf(run: Run): { kind: NoticeKind; title: string } | null {
  if (run.status === 'completed') return { kind: 'finished', title: `${run.botName} finished` }
  if (run.status === 'limit') return { kind: 'failed', title: `${run.botName} reached a limit` }
  return run.status === 'failed' || run.status === 'interrupted' ? { kind: 'failed', title: `${run.botName} failed` } : null
}
