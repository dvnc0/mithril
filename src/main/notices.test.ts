import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, expect, test } from 'vitest'
import type { Approval } from '../shared/policy.ts'
import { startMockMcp } from '../../tests/mock-mcp.ts'
import { BotConfig, defaultBot } from '../shared/bot.ts'
import type { RunStatus } from '../shared/events.ts'
import { describeAsks, makeNotice, NoticeSettings, webRequest, type NoticeKind, type NoticeVia } from '../shared/notice.ts'
import { checkUnused, placeFor } from './checks.ts'
import { McpHub } from './mcp.ts'
import { Notices } from './notices.ts'
import { Reach } from './reach.ts'
import { Store } from './store.ts'

const vault = { encrypt: async (value: string) => Buffer.from(value), decrypt: async (value: Uint8Array) => Buffer.from(value).toString() }
const TOKEN = 'canary-token-123'

const plainAsk = (_id: string, _settings: NoticeSettings, approvals: Approval[]) => {
  const text = describeAsks(approvals.map(({ subject }) => subject))
  return { text, logged: text }
}

let store: Store
let home: string
let botId: string
let site: Awaited<ReturnType<typeof startSite>>
let notices: Notices
let problems: string[]
let retrying: boolean

async function startSite() {
  const seen: { method: string | undefined; url: string | undefined; headers: IncomingHttpHeaders; body: string }[] = []
  const state = { status: 200, answer: 'ok', headers: {} as Record<string, string> }
  const server = createServer((request, response) => {
    void (async () => {
      let body = ''
      for await (const chunk of request) body += String(chunk)
      seen.push({ method: request.method, url: request.url, headers: request.headers, body })
      response.writeHead(state.status, state.headers).end(state.answer)
    })()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { seen, state, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => (server.closeAllConnections(), server.close()) }
}

beforeEach(async () => {
  store = new Store(':memory:')
  home = store.listWorkspaces()[0]?.id ?? ''
  botId = store.saveBot(undefined, BotConfig.parse({ ...defaultBot('p'), name: 'Tester', model: { providerId: 'p', modelId: 'm' } })).id
  site = await startSite()
  problems = []
  retrying = false
  const mcp = new McpHub({ store, vault, openBrowser: async () => {} })
  notices = new Notices({
    store, reach: new Reach({ store, mcp, decrypt: vault.decrypt }), ask: plainAsk, willRetry: () => retrying, onRecord: () => {}, onProblem: (title, body) => problems.push(`${title}: ${body}`), gatherMs: 20, retryMs: 5,
  })
})
afterEach(async () => {
  await notices.stop()
  site.close()
  store.close()
})

const web = (extra: Partial<Extract<NoticeVia, { type: 'web' }>> = {}): NoticeVia => ({ type: 'web', method: 'POST', url: `${site.url}/topic`, headers: {}, body: '{{message}}', ...extra })
const use = (via: NoticeVia, on: NoticeKind[] = ['needs', 'failed', 'finished', 'message']) => notices.save(home, NoticeSettings.parse({ on, via }))
const newRun = (parent: string | null = null) => {
  const bot = store.getBot(botId)
  if (!bot) throw new Error('No bot')
  return store.createRun(bot, 'go', parent)
}
const end = async (status: RunStatus, reason: string | null = null, runId = newRun().id) => {
  notices.update({ type: 'run', run: store.finishRun(runId, status, reason) })
  await notices.settled()
}
const bodies = () => site.seen.map(({ body }) => body)

test('runs that finish or fail are reported, but not ones the user stopped or a bot handed off', async () => {
  use(web())
  const run = newRun()
  store.append(run.id, { type: 'model.result', text: 'All "done"', stopReason: null, usage: null, modelId: 'm', costUsd: null, durationMs: 1, error: null, purpose: 'work' })
  await end('completed', null, run.id)
  await end('failed', 'It broke')
  await end('limit', 'Reached the time limit')
  await end('stopped', 'Stopped by you')
  await end('failed', 'child', newRun(run.id).id)
  retrying = true
  await end('failed', 'will be tried again')
  expect(bodies()).toEqual(['Tester finished\nAll "done"', 'Tester failed\nIt broke', 'Tester reached a limit\nReached the time limit'])
  expect(store.runEvents(run.id).at(-1)?.event).toMatchObject({ type: 'notice.sent', text: 'Tester finished\nAll "done"' })
})

test('only what the user chose is sent, and nothing when it is off', async () => {
  use(web(), ['failed'])
  await end('completed')
  expect(bodies()).toEqual([])
  notices.save(home, null)
  await end('failed')
  expect(bodies()).toEqual([])
})

test('requests made together come in one message, without those already answered', async () => {
  use(web())
  const run = newRun()
  const ask = (host: string) => {
    const approval = store.createApproval(run.id, { kind: 'network', host })
    notices.update({ type: 'approval', approval })
    return approval.id
  }
  ask('a.dev')
  store.setApprovalStatus(ask('b.dev'), 'approved')
  ask('c.dev')
  await expect.poll(bodies).toEqual(['Tester needs you\nWants access to a.dev\nWants access to c.dev'])
  store.runApprovals(run.id).forEach(({ id }) => store.setApprovalStatus(id, 'approved'))
  store.setApprovalStatus(ask('d.dev'), 'denied')
  await new Promise((resolve) => setTimeout(resolve, 60))
  expect(site.seen).toHaveLength(1)
})

test('text cannot break out of JSON, an address or a header', () => {
  const notice = makeNotice('B', 'W', 'Hi', '"}, {"x": "\n{{secrets.KEY}}')
  const via = { type: 'web', method: 'POST', url: 'https://a.dev/{{secrets.KEY}}?t={{details}}', headers: { Title: '{{details}}' }, body: '{"text": "{{details}}"}' } as const
  const request = webRequest(via, notice, new Map([['KEY', 'T1/B2']]))
  expect(JSON.parse(request.body ?? '')).toEqual({ text: notice.details })
  expect(request.headers).toEqual({ 'content-type': 'application/json', Title: '"}, {"x": " {{secrets.KEY}}' })
  expect(request.url).toBe(`https://a.dev/T1/B2?t=${encodeURIComponent(notice.details)}`)
})

test('settings that could leak or not work are refused', () => {
  const problem = (extra: object) => NoticeSettings.safeParse({ on: ['needs'], via: { ...web(), ...extra } }).error?.issues[0]?.message
  expect(problem({})).toBeUndefined()
  expect(problem({ url: 'https://{{bot}}.dev/' })).toContain('cannot be a placeholder')
  expect(problem({ url: 'https://a.dev{{message}}' })).toBeDefined()
  expect(problem({ url: 'http://a.dev/' })).toContain('https://')
  expect(problem({ url: 'https://me:pw@a.dev/' })).toContain('as a secret')
  expect(problem({ headers: { Authorization: 'Bearer abc' } })).toContain('Secrets page')
  expect(problem({ body: '{"text": {{message}}}' })).toContain('not valid JSON')
  expect(problem({ body: '{{massage}}' })).toContain('There is no {{massage}}')
  expect(NoticeSettings.safeParse({ on: ['needs'], via: { type: 'tool', connection: 'c', tool: 't', input: { a: '{{secrets.X}}' } } }).success).toBe(false)
})

test('a secret goes only to its own sites, over https', async () => {
  const save = (hosts: string[]) => store.saveSecret('s', { name: 'NTFY_TOKEN', hosts, valueEnc: Buffer.from(TOKEN) })
  const headers = { Authorization: 'Bearer {{secrets.NTFY_TOKEN}}' }
  expect(() => use(web({ url: 'https://ntfy.sh/x', headers }))).toThrow('no secret named')
  save(['other.dev'])
  expect(() => use(web({ url: 'https://ntfy.sh/x', headers }))).toThrow('may not be sent to ntfy.sh')
  save(['ntfy.sh'])
  use(web({ url: 'https://ntfy.sh/x', headers }))
  expect(() => checkUnused(store, 'secrets', 's')).toThrow('notifications of Personal')
  const other = store.saveWorkspace(undefined, { name: 'Other', folder: null, review: 'risky', schedulesPaused: false }).id
  expect(() => placeFor(store, 'secrets', 's', 'NTFY_TOKEN', other)).toThrow('notifications of Personal')
  expect(() => use(web({ headers }))).toThrow('may not be sent')
  // Changed after the settings were saved: checked again before sending.
  save(['other.dev'])
  await expect(notices.test(home)).rejects.toThrow('may not be sent')
})

test('a failed message is tried once more, and the user hears about it once', async () => {
  use(web())
  site.state.status = 500
  site.state.answer = 'down'
  await end('failed', 'one')
  await end('failed', 'two')
  expect(site.seen).toHaveLength(4)
  expect(problems).toHaveLength(1)
  expect(problems[0]).toContain('answered with status 500: down')
  site.state.status = 200
  await end('failed', 'three')
  site.state.answer = '{"ok":false,"error":"channel_not_found"}'
  await end('failed', 'four')
  expect(problems).toHaveLength(2)
  expect(problems[1]).toContain('channel_not_found')
})

test('a redirect is not followed', async () => {
  use(web())
  const other = await startSite()
  Object.assign(site.state, { status: 307, headers: { location: other.url } })
  await expect(notices.test(home)).rejects.toThrow('status 307')
  expect(other.seen).toEqual([])
  other.close()
})

test('a connection’s tool can carry the message, and its key stays out of errors', async () => {
  const mock = await startMockMcp({ key: { header: 'Authorization', value: `Bearer ${TOKEN}` } })
  try {
    const { id } = store.saveMcpServer(undefined, { name: 'slack', url: mock.url, auth: { type: 'key', header: 'Authorization' }, secretEnc: Buffer.from(TOKEN) })
    store.setMcpTools(id, mock.tools.map((tool) => ({ ...tool, inputSchema: tool.inputSchema as Record<string, unknown> })))
    const via = (tool: string, input: Record<string, string>): NoticeVia => ({ type: 'tool', connection: 'slack', tool, input })
    expect(() => use(via('gone', {}))).toThrow('no tool called gone')
    expect(() => use(via('create_issue', {}))).toThrow('Fill in title')
    expect(() => use(via('create_issue', { title: 'x', count: 'many' }))).toThrow('count must be a number')
    use(via('create_issue', { title: '{{message}}', count: '2' }))
    await end('failed', 'It broke')
    expect(mock.calls).toEqual([{ name: 'create_issue', arguments: { title: 'Tester failed\nIt broke', count: 2 } }])
    expect(() => checkUnused(store, 'connections', id)).toThrow('notifications of Personal')
    use(via('fail', {}))
    await expect(notices.test(home)).rejects.toThrow('It broke')

    const careless = async () => Promise.reject(new Error(`bad key ${TOKEN}`))
    const strict = new Notices({
      store, reach: new Reach({ store, mcp: { connect: careless, secretsOf: async () => [TOKEN] }, decrypt: vault.decrypt }), ask: plainAsk, willRetry: () => false, onRecord: () => {}, onProblem: () => {},
    })
    await expect(strict.test(home)).rejects.toThrow('bad key [redacted]')
  } finally {
    mock.close()
  }
})

const voteAsRun = (ideaVotes: number) => {
  const bot = store.getBot(botId)
  if (!bot) throw new Error('No bot')
  store.saveBot(botId, { ...bot.config, ideaVotes })
  let ideaId = ''
  // As the `improve` tool does: each record is published once, after the vote is saved.
  const vote = async () => {
    const run = newRun()
    let records
    if (ideaId) records = store.voteForIdea(run, ideaId, 'It would have helped')
    else ({ ideaId, records } = store.suggestIdea(run, { title: 'Allow api.dev', why: 'Runs keep asking for api.dev', happened: 'Asked again', change: { kind: 'site', hosts: ['api.dev'] } }))
    for (const record of records) notices.update({ type: 'record', record })
    await notices.settled()
    return ideaId
  }
  return vote
}

test('a proposed idea is told once, with the bot, title, why and votes, and no code to answer with', async () => {
  use(web(), ['needs', 'idea'])
  const vote = voteAsRun(2)
  const id = await vote()
  expect(bodies()).toEqual([])
  await vote()
  expect(store.getIdea(id)?.status).toBe('proposed')
  expect(bodies()).toEqual(['Tester suggests an improvement: Allow api.dev\nRuns keep asking for api.dev\n\n2 runs voted for it. Accept or deny it in Mithril, or with the mithril command. This message cannot be answered.'])
  expect(bodies()[0]).not.toMatch(/\b(yes|no|answer)\s+[A-Z0-9]{6}\b/)
  await vote()
  await vote()
  expect(site.seen).toHaveLength(1)

  // After a restart nothing is sent again, since only the change to proposed is told.
  await notices.stop()
  notices = new Notices({ store, reach: new Reach({ store, mcp: new McpHub({ store, vault, openBrowser: async () => {} }), decrypt: vault.decrypt }), ask: plainAsk, willRetry: () => false, onRecord: () => {}, onProblem: () => {}, gatherMs: 20, retryMs: 5 })
  await vote()
  expect(site.seen).toHaveLength(1)

  // Denied, reopened and proposed again: a new message.
  store.denyIdea(id, null, 'user')
  store.reopenIdea(id, 'user')
  await vote()
  expect(site.seen).toHaveLength(1)
  await vote()
  expect(bodies()).toHaveLength(2)
  expect(bodies()[1]).toContain('suggests an improvement: Allow api.dev')
})

test('a proposed idea is not told unless the user chose it, which existing settings did not', async () => {
  const before = NoticeSettings.parse({ on: ['needs', 'failed', 'finished', 'message'], via: web() })
  expect(before.on).not.toContain('idea')
  notices.save(home, before)
  const vote = voteAsRun(1)
  const id = await vote()
  expect(store.getIdea(id)?.status).toBe('proposed')
  await end('failed', 'It broke')
  expect(bodies()).toEqual(['Tester failed\nIt broke'])
})

test('a message about an idea that cannot be sent leaves the idea and the vote alone', async () => {
  use(web(), ['idea'])
  site.state.status = 500
  const vote = voteAsRun(1)
  const id = await vote()
  expect(store.getIdea(id)).toMatchObject({ status: 'proposed', votes: 1 })
  expect(site.seen).toHaveLength(2)
  expect(problems).toHaveLength(1)
})
