import { request as httpsRequest } from 'node:https'
import { connect as tlsConnect } from 'node:tls'
import { dialPublic } from '../egress/addresses.ts'

export type Answer = { status: number; text: string }

const TIMEOUT_MS = 30_000

/** An https request that cannot reach this computer or its network, since a bot file may have chosen the address. */
export async function fetchPublic(address: string, headers: Record<string, string>, maxLength: number): Promise<Answer> {
  const url = new URL(address)
  if (url.protocol !== 'https:') throw new Error('Use an https:// address')
  const socket = await dialPublic(url.hostname, Number(url.port || 443))
  return new Promise((resolve, reject) => {
    const request = httpsRequest(url, {
      headers: { 'user-agent': 'mithril', accept: 'application/json, */*', ...headers },
      createConnection: () => tlsConnect({ socket, servername: url.hostname, ALPNProtocols: ['http/1.1'] }),
    })
    const timer = setTimeout(() => request.destroy(new Error('The site took too long')), TIMEOUT_MS)
    request.on('close', () => {
      clearTimeout(timer)
      socket.destroy()
    })
    request.on('error', reject)
    request.on('response', (response) => {
      let text = ''
      const done = () => resolve({ status: response.statusCode ?? 0, text })
      response.setEncoding('utf8')
      response.on('error', reject)
      response.on('end', done)
      response.on('data', (part: string) => {
        text += part
        if (text.length <= maxLength) return
        text = text.slice(0, maxLength)
        done()
        request.destroy()
      })
    })
    request.end()
  })
}
