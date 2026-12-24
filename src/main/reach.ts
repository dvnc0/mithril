import { errorMessage } from '../shared/errors.ts'
import { fill } from '../shared/expression.ts'
import { matchesHost } from '../shared/hosts.ts'
import { buildInput, inputFields, type McpServer, type McpTool } from '../shared/mcp.ts'
import { fillJson, makeNotice, secretsIn, webRequest, type Notice, type NoticeVia } from '../shared/notice.ts'
import { visibleIn } from '../shared/workspace.ts'
import { fetchPublic } from './public.ts'
import type { McpHub } from './mcp.ts'
import { redactText } from './redact.ts'
import type { Store } from './store.ts'

const TIMEOUT_MS = 30_000
const MAX_ANSWER = 1_000_000

type Deps = { store: Store; mcp: Pick<McpHub, 'connect' | 'secretsOf'>; decrypt: (value: Uint8Array) => Promise<string> }

/** Uses a connection's tool or a web request for the user, not for a bot. */
export class Reach {
  constructor(private readonly deps: Deps) {}

  /** Gives what came back. Neither that nor an error holds a secret. */
  async use(workspaceId: string, via: NoticeVia, notice: Notice, { publicOnly = false } = {}): Promise<string> {
    const hidden: string[] = []
    try {
      const text = via.type === 'tool' ? await this.callTool(workspaceId, via, notice, hidden) : await this.request(workspaceId, via, notice, hidden, publicOnly)
      return redactText(text, hidden)
    } catch (error) {
      throw new Error(redactText(errorMessage(error), hidden).slice(0, 500))
    }
  }

  /** Throws a message for the user if this could not work. */
  check(workspaceId: string, via: NoticeVia): void {
    if (via.type === 'tool') {
      const { tool } = this.toolFor(workspaceId, via)
      const missing = inputFields(tool).find(({ name, required }) => required && !via.input[name])
      if (missing) throw new Error(`Fill in ${missing.name}`)
      toolInput(tool, via.input, makeNotice('Bot', 'Workspace', 'Title', 'Details'))
      return
    }
    const site = URL.parse(fill(via.url, () => 'x'))
    for (const name of secretsIn(via)) {
      const secret = this.deps.store.findSecret(workspaceId, name)
      if (!secret) throw new Error(`There is no secret named ${name}`)
      if (site?.protocol !== 'https:' || !secret.hosts.some((pattern) => matchesHost(pattern, site.hostname))) throw new Error(`${name} may not be sent to ${site?.host}. Add the site to the secret first`)
    }
  }

  private async callTool(workspaceId: string, via: Extract<NoticeVia, { type: 'tool' }>, notice: Notice, hidden: string[]): Promise<string> {
    const { server, tool } = this.toolFor(workspaceId, via)
    hidden.push(...(await this.deps.mcp.secretsOf(server.id)))
    const session = await this.deps.mcp.connect(server.id)
    try {
      return await session.call(tool.name, toolInput(tool, via.input, notice))
    } finally {
      await session.close().catch(() => {})
    }
  }

  private async request(workspaceId: string, via: Extract<NoticeVia, { type: 'web' }>, notice: Notice, hidden: string[], publicOnly: boolean): Promise<string> {
    this.check(workspaceId, via)
    const secrets = new Map<string, string>()
    for (const name of secretsIn(via)) {
      const secret = this.deps.store.findSecret(workspaceId, name)
      if (secret) secrets.set(name, await this.deps.decrypt(secret.valueEnc))
    }
    hidden.push(...secrets.values())
    const { url, ...request } = webRequest(via, notice, secrets)
    // Following a redirect could take a secret to another site.
    const ordinary = async () => {
      const response = await fetch(url, { ...request, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) })
      return { status: response.status, text: await readText(response) }
    }
    const { status, text } = await (publicOnly ? fetchPublic(url, request.headers, MAX_ANSWER) : ordinary()).catch((error: unknown) => {
      const { cause } = error as { cause?: unknown }
      throw new Error(`Could not reach ${targetOf(via)}: ${errorMessage(cause ?? error)}`)
    })
    if (status < 200 || status > 299) throw new Error(`${targetOf(via)} answered with status ${status}: ${text.slice(0, 300)}`)
    // Slack and others report a refusal in a successful answer.
    if (/^\s*\{\s*"ok"\s*:\s*false/.test(text)) throw new Error(`${targetOf(via)} refused: ${text.slice(0, 300)}`)
    return text
  }

  private toolFor(workspaceId: string, via: Extract<NoticeVia, { type: 'tool' }>): { server: McpServer; tool: McpTool } {
    const server = visibleIn(this.deps.store.listMcpServers(), workspaceId).find(({ name }) => name === via.connection)
    if (!server) throw new Error(`There is no connection called ${via.connection}`)
    const tool = server.tools.find(({ name }) => name === via.tool)
    if (!tool) throw new Error(`${via.connection} has no tool called ${via.tool}. Load its tools again on the Connections page`)
    return { server, tool }
  }
}

export const targetOf = (via: NoticeVia) => (via.type === 'tool' ? `${via.connection}: ${via.tool}` : (URL.parse(fill(via.url, () => 'x'))?.host ?? 'the site'))

function toolInput(tool: McpTool, input: Record<string, string>, notice: Notice): Record<string, unknown> {
  const types = new Map(inputFields(tool).map(({ name, type }) => [name, type]))
  const value = (name: string) => notice[name as keyof Notice]
  return buildInput(tool, Object.fromEntries(Object.entries(input).map(([name, template]) => [name, (types.get(name) === 'string' ? fill : fillAny)(template, value)])))
}
/** Other kinds of field are JSON, or text that happens to have no type. */
const fillAny: typeof fill = (template, valueOf) => (/^\s*(\[|\{(?!\{))/.test(template) ? fillJson : fill)(template, valueOf)

/** The site decides how much it sends, so this stops at some point. */
async function readText(response: Response): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let text = ''
  while (text.length < MAX_ANSWER) {
    const { done, value } = await reader.read()
    if (done) break
    text += decoder.decode(value, { stream: true })
  }
  await reader.cancel().catch(() => {})
  return text
}
