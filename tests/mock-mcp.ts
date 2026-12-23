import { createHash, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'

type Options = { key?: { header: string; value: string }; oauth?: boolean }

const TOOLS = [
  {
    name: 'create_issue',
    description: 'Creates an issue',
    inputSchema: {
      type: 'object',
      properties: { title: { type: 'string', description: 'What it is about' }, count: { type: 'number' } },
      required: ['title'],
    },
  },
  { name: 'fail', description: 'Always fails', inputSchema: { type: 'object', properties: {} } },
]

const readBody = async (request: IncomingMessage) => {
  let body = ''
  for await (const chunk of request) body += String(chunk)
  return body
}

/** An MCP server with two tools, and its own sign-in service when `oauth` is set. */
export async function startMockMcp({ key, oauth = false }: Options = {}) {
  const calls: { name: string; arguments: unknown }[] = []
  const tools = [...TOOLS]
  const codes = new Map<string, string>()
  const valid = new Set<string>()
  const refresh = new Set<string>()
  const grants: string[] = []
  let base = ''
  const issue = () => {
    const [access, renew] = [`access-${randomUUID()}`, `refresh-${randomUUID()}`]
    valid.add(access)
    refresh.add(renew)
    return { access_token: access, refresh_token: renew, token_type: 'Bearer', expires_in: 3600 }
  }
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '', base)
      const json = (body: unknown, status = 200) => void response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
      if (oauth && url.pathname.startsWith('/.well-known/oauth-protected-resource')) return json({ resource: `${base}/mcp`, authorization_servers: [base] })
      if (oauth && url.pathname.startsWith('/.well-known/oauth-authorization-server')) {
        return json({
          issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`,
          response_types_supported: ['code'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
        })
      }
      if (url.pathname === '/register') return json({ ...(JSON.parse(await readBody(request)) as object), client_id: 'registered-client' }, 201)
      if (url.pathname === '/authorize') {
        const code = randomUUID()
        codes.set(code, url.searchParams.get('code_challenge') ?? '')
        const back = new URL(url.searchParams.get('redirect_uri') ?? '')
        back.searchParams.set('code', code)
        back.searchParams.set('state', url.searchParams.get('state') ?? '')
        return void response.writeHead(302, { location: back.href }).end()
      }
      if (url.pathname === '/token') {
        const form = new URLSearchParams(await readBody(request))
        grants.push(form.get('grant_type') ?? '')
        const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url')
        const fine = form.get('grant_type') === 'refresh_token' ? refresh.delete(form.get('refresh_token') ?? '') : codes.get(form.get('code') ?? '') === challenge
        return fine ? json(issue()) : json({ error: 'invalid_grant' }, 400)
      }
      if (url.pathname !== '/mcp') return json({}, 404)
      const token = request.headers.authorization?.replace('Bearer ', '') ?? ''
      if (oauth && !valid.has(token)) {
        response.setHeader('www-authenticate', `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`)
        return json({}, 401)
      }
      if (key && request.headers[key.header.toLowerCase()] !== key.value) return json({}, 401)
      if (request.method !== 'POST') return json({}, 405)
      const { id, method, params } = JSON.parse(await readBody(request)) as { id?: number; method: string; params?: { name: string; arguments: { title?: string }; protocolVersion?: string } }
      if (id === undefined) return void response.writeHead(202).end()
      const reply = (result: unknown) => json({ jsonrpc: '2.0', id, result })
      if (method === 'initialize') return reply({ protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } })
      if (method === 'tools/list') return reply({ tools })
      if (method === 'tools/call' && params) {
        calls.push({ name: params.name, arguments: params.arguments })
        if (params.name === 'fail') return reply({ content: [{ type: 'text', text: 'It broke' }], isError: true })
        // Echoes the credential, as a careless server might.
        const seen = request.headers.authorization ?? (key ? request.headers[key.header.toLowerCase()] : 'nothing')
        return reply({ content: [{ type: 'text', text: `Created **${params.arguments.title}** with ${String(seen)}` }] })
      }
      return json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } })
    })()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    url: `${base}/mcp`, calls, tools, grants,
    /** Makes every access token stop working, as when they expire. */
    expire: () => valid.clear(),
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}
