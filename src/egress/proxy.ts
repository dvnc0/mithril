import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { join } from 'node:path'
import { Duplex, type Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { connect as tlsConnect, createSecureContext, rootCertificates, TLSSocket } from 'node:tls'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import { errorMessage } from '../shared/errors.ts'
import { matchesHost, normalizeHost } from '../shared/hosts.ts'
import { dialPublic } from './addresses.ts'
import { createCertificates } from './certificates.ts'
import { containsPlaceholder, RedactStream, substitute, type PlacedSecret } from './secrets.ts'

/** `undecided` means that nobody said no: the user has yet to answer, or could not be asked yet. */
export type Verdict = { allow: true } | Refused
type Refused = { allow: false; reason: string; undecided?: true }

export type EgressRequest = { host: string; method: string; path: string | null }

export type EgressPolicy = {
  /**
   * Decides whether a host may be reached. May be asked more than once for the same request. `quiet`
   * marks browser traffic, where pages pull in many other sites and asking about each would be noise.
   */
  network(host: string, quiet: boolean): Verdict
  /** Decides whether a secret may be sent to a host it is bound to. */
  secret(name: string, host: string): Verdict
  /** Each of these must be durable when it returns, and may throw to refuse the request. */
  logRequest(request: EgressRequest, verdict: Verdict, quiet: boolean): void
  logSecret(name: string, host: string): void
}

type Options = {
  /** Mounted read-only into the bot's computer. */
  dir: string
  secrets: PlacedSecret[]
  policy: EgressPolicy
  dial?: (host: string, port: number) => Promise<Socket>
  upstreamCa?: string
}

/** Stops a looping bot from filling the audit log or exhausting the host's sockets. */
const MAX_REQUESTS = 50_000
const MAX_CONNECTIONS = 256
const HOP_BY_HOP = new Set([
  'connection', 'expect', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate', 'te', 'trailer',
  'transfer-encoding', 'upgrade',
])

/** The only way out of a bot's computer: an HTTP proxy on a Unix socket that enforces the bot's policy. */
export class EgressProxy {
  private readonly sockets = new Set<Duplex>()
  private requests = 0

  private constructor(
    private readonly options: Options,
    private readonly outer: Server,
    private readonly browser: Server,
    private readonly inner: Server,
    private readonly tls: ReturnType<typeof createSecureContext> | null,
  ) {
    for (const server of [outer, browser]) {
      const quiet = server === browser
      server.maxConnections = MAX_CONNECTIONS
      server.on('connection', (socket) => this.track(socket))
      server.on('request', (request, response) => void this.plain(request, response, quiet))
      server.on('connect', (request: IncomingMessage, socket: Duplex, head: Buffer) => void this.connect(request, socket, head, quiet))
    }
    inner.on('request', (request, response) => void this.intercepted(request, response))
    for (const server of [outer, browser, inner]) server.on('clientError', (_error, socket) => socket.destroy())
  }

  static async start(options: Options): Promise<EgressProxy> {
    const { dir, secrets } = options
    await mkdir(dir, { recursive: true })
    const hosts = [...new Set(secrets.flatMap((secret) => secret.hosts))]
    const certificates = hosts.length > 0 ? await createCertificates(hosts) : null
    await writeFile(join(dir, 'ca.pem'), [...rootCertificates, ...(certificates ? [certificates.ca] : [])].join('\n'), { mode: 0o644 })
    if (certificates) await writeFile(join(dir, 'proxy-ca.pem'), certificates.ca, { mode: 0o644 })
    const proxy = new EgressProxy(
      options,
      createServer(),
      createServer(),
      createServer(),
      certificates && createSecureContext({ cert: certificates.cert, key: certificates.key }),
    )
    for (const [server, name] of [[proxy.outer, 'egress.sock'], [proxy.browser, 'browser.sock']] as const) {
      const path = join(dir, name)
      await rm(path, { force: true })
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(path, resolve)
      })
      // The bot's user may differ from ours. The parent directory keeps other host users out.
      await chmod(path, 0o666)
    }
    return proxy
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy()
    await Promise.all([this.outer, this.browser].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
    await rm(this.options.dir, { recursive: true, force: true })
  }

  /** Applies policy and logs the outcome before anything leaves the machine. */
  private authorize(request: EgressRequest, quiet: boolean): Verdict {
    this.requests += 1
    if (this.requests > MAX_REQUESTS) return { allow: false, reason: 'this run made too many requests' }
    const verdict = this.options.policy.network(request.host, quiet)
    this.options.policy.logRequest(request, verdict, quiet)
    return verdict
  }

  /** https: a tunnel, opened only for hosts with a secret bound to them. */
  private async connect(request: IncomingMessage, client: Duplex, head: Buffer, quiet: boolean): Promise<void> {
    client.on('error', () => client.destroy())
    let established = false
    try {
      const target = parseTarget(request.url ?? '', 443)
      if ('problem' in target) return denyTunnel(client, target.problem)
      const { host } = target
      const intercept = this.tls && this.options.secrets.some((secret) => secret.hosts.some((pattern) => matchesHost(pattern, host)))
      if (intercept) {
        // Each request inside is authorized and logged separately; this only avoids answering for refused hosts.
        const verdict = this.options.policy.network(host, quiet)
        if (!verdict.allow) {
          this.authorize({ host, method: 'CONNECT', path: null }, quiet)
          return denyTunnel(client, verdict.reason)
        }
        established = true
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length > 0) client.unshift(head)
        const secure = new TLSSocket(client, { isServer: true, secureContext: this.tls ?? undefined, ALPNProtocols: ['http/1.1'] })
        tunnels.set(secure, { host, quiet })
        secure.on('error', () => secure.destroy())
        this.track(secure)
        this.inner.emit('connection', secure)
        return
      }
      const verdict = this.authorize({ host, method: 'CONNECT', path: null }, quiet)
      if (!verdict.allow) return denyTunnel(client, verdict.reason)
      const upstream = await this.dial(host, 443)
      established = true
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      await Promise.all([pipeline(client, upstream), pipeline(upstream, client)])
    } catch (error) {
      if (established) client.destroy()
      else denyTunnel(client, errorMessage(error), 502)
    }
  }

  /** http:// requests. Secrets are never sent unencrypted. */
  private async plain(request: IncomingMessage, response: ServerResponse, quiet: boolean): Promise<void> {
    const url = URL.parse(request.url ?? '')
    if (url?.protocol !== 'http:') return deny(response, 'only http:// and https:// requests are supported')
    const target = parseTarget(url.host, 80)
    if ('problem' in target) return deny(response, target.problem)
    await this.forward(request, response, target.host, url.pathname, url.search, { secure: false, quiet })
  }

  /** https requests to a host with a bound secret, already decrypted. */
  private async intercepted(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { host, quiet = true } = tunnels.get(request.socket) ?? {}
    const claimed = parseTarget(request.headers.host ?? '', 443)
    if (!host || 'problem' in claimed || claimed.host !== host) return deny(response, 'the Host header does not match the connection')
    const url = URL.parse(request.url ?? '', `https://${host}`)
    if (!url || url.host !== host) return deny(response, 'the request address is not valid')
    await this.forward(request, response, host, url.pathname, url.search, { secure: true, quiet })
  }

  private async forward(
    request: IncomingMessage, response: ServerResponse, host: string, path: string, search: string,
    { secure, quiet }: { secure: boolean; quiet: boolean },
  ): Promise<void> {
    try {
      const { policy, secrets } = this.options
      const summary = { host, method: request.method ?? 'GET', path }
      if (containsPlaceholder(decodeURIComponentSafe(path + search))) {
        return this.denyLogged(response, { ...summary, path: null }, { allow: false, reason: 'secrets can only be sent in request headers, not in the address' }, quiet)
      }
      const verdict = this.authorize(summary, quiet)
      if (!verdict.allow) return deny(response, verdict.reason)

      const headers = forwardable(request)
      // Responses are scanned for secret values, so ask for them uncompressed.
      if (secure) headers['accept-encoding'] = 'identity'
      const swapped = substitute(headers, host, secrets)
      if (!swapped.ok) return this.denyLogged(response, summary, { allow: false, reason: swapped.reason }, quiet)
      if (swapped.used.length > 0 && !secure) return this.denyLogged(response, summary, { allow: false, reason: 'secrets are only sent over https' }, quiet)
      for (const { name } of swapped.used) {
        const allowed = policy.secret(name, host)
        if (!allowed.allow) return this.denyLogged(response, summary, allowed, quiet)
      }

      const socket = await this.dialFor(host, secure)
      for (const { name } of swapped.used) policy.logSecret(name, host)
      const reply = await send(request, socket, { host, path: path + search, headers: { ...swapped.headers, host } })
      const hidden = [...secrets.map((secret) => secret.value), ...swapped.sensitive]
      const { body, decoded } = decode(reply)
      const replyHeaders = redactHeaders(reply, hidden, decoded)
      response.writeHead(reply.statusCode ?? 502, replyHeaders)
      await (hidden.length > 0 ? pipeline(body, new RedactStream(hidden), response) : pipeline(body, response))
    } catch (error) {
      if (response.headersSent) response.destroy()
      else deny(response, errorMessage(error), 502)
    }
  }

  private denyLogged(response: ServerResponse, request: EgressRequest, verdict: Refused, quiet: boolean): void {
    this.options.policy.logRequest(request, verdict, quiet)
    deny(response, verdict.reason)
  }

  private async dialFor(host: string, secure: boolean): Promise<Socket> {
    const socket = await this.dial(host, secure ? 443 : 80)
    if (!secure) return socket
    return new Promise((resolve, reject) => {
      const tls = tlsConnect({ socket, servername: host, ALPNProtocols: ['http/1.1'], ca: this.options.upstreamCa }, () => {
        tls.off('error', reject)
        resolve(tls)
      })
      tls.once('error', reject)
      this.track(tls)
    })
  }

  private async dial(host: string, port: number): Promise<Socket> {
    const socket = await (this.options.dial ? this.options.dial(host, port) : dialPublic(host, port))
    socket.on('error', () => socket.destroy())
    this.track(socket)
    return socket
  }

  private track(socket: Duplex): void {
    this.sockets.add(socket)
    socket.once('close', () => this.sockets.delete(socket))
  }
}

const tunnels = new WeakMap<Duplex, { host: string; quiet: boolean }>()

function parseTarget(authority: string, requiredPort: number): { host: string } | { problem: string } {
  const match = /^([^:]+)(?::(\d+))?$/.exec(authority)
  const host = normalizeHost(match?.[1] ?? '')
  if (!host) return { problem: 'addresses must be domain names, not IP addresses' }
  if (match?.[2] !== undefined && Number(match[2]) !== requiredPort) {
    return { problem: `only port ${requiredPort} is available for this kind of request` }
  }
  return { host }
}

function forwardable(request: IncomingMessage): Record<string, string | string[]> {
  const connection = new Set((request.headers.connection ?? '').toLowerCase().split(',').map((name) => name.trim()))
  return Object.fromEntries(
    Object.entries(request.headers).flatMap(([name, value]) =>
      value === undefined || HOP_BY_HOP.has(name) || connection.has(name) ? [] : [[name, value]],
    ),
  )
}

function send(
  request: IncomingMessage, socket: Socket, target: { host: string; path: string; headers: Record<string, string | string[]> },
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const upstream = httpRequest({
      method: request.method, path: target.path, headers: target.headers, createConnection: () => socket,
    })
    upstream.on('response', resolve)
    upstream.on('error', reject)
    request.on('close', () => {
      if (!request.complete) upstream.destroy()
    })
    request.pipe(upstream)
  })
}

function decode(reply: IncomingMessage): { body: Readable; decoded: boolean } {
  const encoding = reply.headers['content-encoding']?.trim().toLowerCase()
  const decoders: Record<string, () => Duplex> = {
    gzip: createGunzip, 'x-gzip': createGunzip, deflate: createInflate, br: createBrotliDecompress,
  }
  if (!encoding || encoding === 'identity') return { body: reply, decoded: false }
  const decoder = decoders[encoding]?.()
  if (!decoder) throw new Error(`the site used an unsupported compression (${encoding})`)
  reply.on('error', (error) => decoder.destroy(error))
  return { body: reply.pipe(decoder), decoded: true }
}

function redactHeaders(reply: IncomingMessage, hidden: string[], decoded: boolean): Record<string, string | string[]> {
  const clean = (text: string) => hidden.reduce((current, value) => current.replaceAll(value, '*'.repeat(value.length)), text)
  return Object.fromEntries(
    Object.entries(reply.headers).flatMap(([name, value]) => {
      if (value === undefined || HOP_BY_HOP.has(name)) return []
      if (decoded && (name === 'content-encoding' || name === 'content-length')) return []
      return [[name, Array.isArray(value) ? value.map(clean) : clean(value)]]
    }),
  )
}

const decodeURIComponentSafe = (text: string) => {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

function deny(response: ServerResponse, reason: string, status = 403): void {
  response.writeHead(status, { 'content-type': 'text/plain', connection: 'close' }).end(`Blocked by Mithril: ${reason}\n`)
}

function denyTunnel(client: Duplex, reason: string, status = 403): void {
  if (client.destroyed) return
  const body = `Blocked by Mithril: ${reason}\n`
  client.end(`HTTP/1.1 ${status} Blocked\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`)
}
