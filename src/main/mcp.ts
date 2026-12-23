import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  Client, SdkHttpError, SSEClientTransport, StreamableHTTPClientTransport, UnauthorizedError,
  type OAuthClientProvider, type OAuthDiscoveryState, type StoredOAuthClientInformation, type StoredOAuthTokens,
} from '@modelcontextprotocol/client'
import { errorMessage } from '../shared/errors.ts'
import type { McpServer, McpTool } from '../shared/mcp.ts'
import type { Store } from './store.ts'

const CONNECT_MS = 20_000
const CALL_MS = 120_000
const SIGN_IN_MS = 5 * 60_000
const MAX_TOOLS = 300
const MAX_RESULT = 100_000
/** Fixed, since a server only sends people back to the address it was told about. */
export const REDIRECT_PORT = 33418

/** What a sign-in leaves behind. Stored encrypted as one piece. */
type SignIn = { client?: StoredOAuthClientInformation; tokens?: StoredOAuthTokens; discovery?: OAuthDiscoveryState }

type Vault = { encrypt: (value: string) => Promise<Uint8Array>; decrypt: (value: Uint8Array) => Promise<string> }
type Deps = { store: Store; vault: Vault; openBrowser: (url: string) => Promise<void>; redirectPort?: number }

export type McpSession = {
  /** The tool's answer as text. Throws if the tool reports an error. */
  call: (tool: string, input: Record<string, unknown>) => Promise<string>
  close: () => Promise<void>
}

/** Connects to MCP servers from the main process, so keys and tokens never reach a bot or its container. */
export class McpHub {
  private cancelSignIn: (() => void) | null = null

  constructor(private readonly deps: Deps) {}

  async connect(name: string): Promise<McpSession> {
    const server = this.deps.store.listMcpServers().find((other) => other.name === name)
    if (!server) throw new Error(`There is no connection called ${name}`)
    const client = await this.open(server, null)
    return {
      call: async (tool, input) => {
        const result = await client.callTool({ name: tool, arguments: input }, { timeout: CALL_MS })
        const text = readContent(result)
        if ('isError' in result && result.isError) throw new Error(text || 'The tool reported an error')
        return text
      },
      close: () => client.close(),
    }
  }

  /** Everything that must stay out of logs and away from bots. */
  async secretsOf(name: string): Promise<string[]> {
    const server = this.deps.store.listMcpServers().find((other) => other.name === name)
    if (!server) return []
    const { tokens, client } = await this.signInOf(server.id)
    const secret = await this.secretOf(server.id)
    return [secret, tokens?.access_token, tokens?.refresh_token, client?.client_secret].filter((value) => typeof value === 'string' && value.length >= 8) as string[]
  }

  /** Asks a server what it offers and remembers it as what the user has seen. */
  async loadTools(id: string): Promise<McpServer> {
    const client = await this.open(this.server(id), null)
    try {
      this.deps.store.setMcpTools(id, await listTools(client))
    } finally {
      await client.close()
    }
    return this.server(id)
  }

  /** Sends the user to sign in with their own browser, then loads the tools. */
  async signIn(id: string): Promise<McpServer> {
    const server = this.server(id)
    if (server.auth.type !== 'oauth') throw new Error('This connection does not use sign-in')
    this.cancelSignIn?.()
    const callback = await listenForCallback(this.deps.redirectPort ?? REDIRECT_PORT)
    this.cancelSignIn = callback.cancel
    try {
      const provider = this.provider(server, { redirectUrl: callback.url, state: callback.state })
      const transport = this.transport(server, StreamableHTTPClientTransport, {}, provider)
      try {
        const client = newClient()
        await client.connect(transport, { timeout: CONNECT_MS })
        // It let us in without asking, perhaps with an earlier sign-in.
        await client.close()
      } catch (error) {
        if (!(error instanceof UnauthorizedError)) throw error
        await transport.finishAuth(await callback.answer)
      } finally {
        await transport.close()
      }
    } finally {
      callback.cancel()
    }
    return this.loadTools(id)
  }

  async signOut(id: string): Promise<McpServer> {
    this.deps.store.setMcpSignIn(id, null)
    return this.server(id)
  }

  private server(id: string): McpServer {
    const server = this.deps.store.listMcpServers().find((other) => other.id === id)
    if (!server) throw new Error('That connection no longer exists')
    return server
  }

  private async open(server: McpServer, provider: OAuthClientProvider | null): Promise<Client> {
    const headers = await this.headers(server)
    const auth = provider ?? (server.auth.type === 'oauth' ? this.provider(server, null) : undefined)
    const attempt = async (kind: typeof StreamableHTTPClientTransport | typeof SSEClientTransport) => {
      const client = newClient()
      try {
        await client.connect(this.transport(server, kind, headers, auth), { timeout: CONNECT_MS })
        return client
      } catch (error) {
        await client.close().catch(() => {})
        throw error
      }
    }
    try {
      return await attempt(StreamableHTTPClientTransport).catch((error: unknown) => {
        // Older servers only know the previous kind of connection.
        if (error instanceof SdkHttpError && [400, 404, 405].includes(error.status)) return attempt(SSEClientTransport)
        throw error
      })
    } catch (error) {
      const refused = error instanceof UnauthorizedError || (error instanceof SdkHttpError && [401, 403].includes(error.status))
      if (refused) throw new Error(server.auth.type === 'oauth' ? `Sign in to ${server.name} on the Connections page` : `${server.name} refused the connection. Check how it signs in on the Connections page`)
      throw new Error(`Could not connect to ${server.name}: ${errorMessage(error).slice(0, 300)}`)
    }
  }

  private transport(server: McpServer, Kind: typeof StreamableHTTPClientTransport | typeof SSEClientTransport, headers: Record<string, string>, authProvider?: OAuthClientProvider) {
    // The library's default of not following redirects to other sites matters here: a key would go with them.
    return new Kind(new URL(server.url), { requestInit: { headers }, ...(authProvider && { authProvider }) })
  }

  private async headers({ id, name, auth }: McpServer): Promise<Record<string, string>> {
    if (auth.type !== 'key') return {}
    const key = await this.secretOf(id)
    if (!key) throw new Error(`Enter the API key for ${name} on the Connections page`)
    return { [auth.header]: auth.header.toLowerCase() === 'authorization' && !key.includes(' ') ? `Bearer ${key}` : key }
  }

  private async secretOf(id: string): Promise<string | null> {
    const stored = this.deps.store.getMcpSecrets(id).secret
    return stored ? this.deps.vault.decrypt(stored) : null
  }

  private async signInOf(id: string): Promise<SignIn> {
    const stored = this.deps.store.getMcpSecrets(id).signIn
    return stored ? (JSON.parse(await this.deps.vault.decrypt(stored)) as SignIn) : {}
  }

  /** `interactive` is null during runs, when nobody may be there to sign in. */
  private provider(server: McpServer, interactive: { redirectUrl: string; state: string } | null): OAuthClientProvider {
    const { store, vault, openBrowser } = this.deps
    const { id } = server
    const auth = server.auth.type === 'oauth' ? server.auth : { clientId: '', scope: '' }
    const redirectUrl = interactive?.redirectUrl ?? `http://127.0.0.1:${this.deps.redirectPort ?? REDIRECT_PORT}/callback`
    const save = async (change: Partial<SignIn>) => {
      const next = { ...(await this.signInOf(id)), ...change }
      store.setMcpSignIn(id, await vault.encrypt(JSON.stringify(next)), next.tokens !== undefined)
    }
    let verifier = ''
    return {
      redirectUrl,
      clientMetadata: {
        client_name: 'Mithril',
        redirect_uris: [redirectUrl],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        ...(auth.scope && { scope: auth.scope }),
      },
      state: () => interactive?.state ?? '',
      clientInformation: async () => {
        if (!auth.clientId) return (await this.signInOf(id)).client
        const secret = await this.secretOf(id)
        return { client_id: auth.clientId, ...(secret && { client_secret: secret }) }
      },
      saveClientInformation: (client) => save({ client }),
      tokens: async () => (await this.signInOf(id)).tokens,
      saveTokens: (tokens) => save({ tokens }),
      saveDiscoveryState: (discovery) => save({ discovery }),
      discoveryState: async () => (await this.signInOf(id)).discovery,
      saveCodeVerifier: (value) => void (verifier = value),
      codeVerifier: () => verifier,
      redirectToAuthorization: async (url) => {
        if (!interactive) throw new UnauthorizedError('Sign-in needed')
        const local = ['localhost', '127.0.0.1'].includes(url.hostname)
        if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new Error('This server gave an unsafe sign-in address')
        await openBrowser(url.href)
      },
      invalidateCredentials: async (scope) => {
        if (scope === 'all') return store.setMcpSignIn(id, null)
        if (scope === 'verifier') return
        const rest = await this.signInOf(id)
        delete rest[scope]
        store.setMcpSignIn(id, await vault.encrypt(JSON.stringify(rest)), rest.tokens !== undefined)
      },
    }
  }
}

const newClient = () => new Client({ name: 'mithril', version: '1.0.0' })

async function listTools(client: Client): Promise<McpTool[]> {
  const tools: McpTool[] = []
  let cursor: string | undefined
  do {
    const page = await client.listTools(cursor ? { cursor } : {}, { timeout: CONNECT_MS })
    for (const { name, description = '', inputSchema } of page.tools) tools.push({ name, description: description.slice(0, 2000), inputSchema })
    cursor = page.nextCursor
  } while (cursor && tools.length < MAX_TOOLS)
  return tools.slice(0, MAX_TOOLS)
}

function readContent(result: object): string {
  const { content, structuredContent } = result as { content?: { type: string; text?: string; resource?: { text?: string } }[]; structuredContent?: unknown }
  const parts = (content ?? []).map((block) => block.text ?? block.resource?.text ?? `(${block.type}, not shown)`)
  const text = parts.length > 0 ? parts.join('\n') : structuredContent === undefined ? '' : JSON.stringify(structuredContent)
  return text.length > MAX_RESULT ? `${text.slice(0, MAX_RESULT)}\n(the rest was cut off)` : text
}

/** Waits on this computer only for the browser to come back from signing in. */
async function listenForCallback(port: number): Promise<{ url: string; state: string; answer: Promise<URLSearchParams>; cancel: () => void }> {
  const state = randomBytes(24).toString('base64url')
  let resolve: (params: URLSearchParams) => void = () => {}
  let reject: (error: Error) => void = () => {}
  const answer = new Promise<URLSearchParams>((onAnswer, onError) => {
    resolve = onAnswer
    reject = onError
  })
  answer.catch(() => {})
  const server = createServer((request, response) => {
    const url = URL.parse(request.url ?? '', 'http://127.0.0.1')
    const given = Buffer.from(url?.searchParams.get('state') ?? '')
    const expected = Buffer.from(state)
    response.setHeader('content-type', 'text/plain; charset=utf-8')
    if (url?.pathname !== '/callback' || given.length !== expected.length || !timingSafeEqual(given, expected)) {
      response.writeHead(404).end('Not found')
      return
    }
    const worked = url.searchParams.has('code')
    response.end(worked ? 'You are signed in. You can close this tab and go back to Mithril.' : 'Sign-in did not finish. Go back to Mithril and try again.')
    if (worked) resolve(url.searchParams)
    else reject(new Error('The sign-in was refused or cancelled'))
  })
  await new Promise<void>((done, failed) => {
    server.once('error', () => failed(new Error(`Sign-in needs port ${port} on this computer, which another program is using`)))
    server.listen(port, '127.0.0.1', done)
  })
  const timer = setTimeout(() => reject(new Error('Nobody finished signing in within 5 minutes')), SIGN_IN_MS)
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`,
    state,
    answer,
    cancel: () => {
      clearTimeout(timer)
      reject(new Error('The sign-in was cancelled'))
      server.close()
      server.closeIdleConnections()
    },
  }
}
