import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer } from 'node:https'
import { connect, type AddressInfo, type Socket } from 'node:net'
import { createCertificates } from '../src/egress/certificates.ts'

/** A local https server standing in for the internet. `dial` sends every host to it. */
export async function startUpstream(hosts: string[], handle: (request: IncomingMessage, response: ServerResponse) => void) {
  const { ca, cert, key } = await createCertificates(hosts)
  const server = createServer({ cert, key }, handle)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const dialed: string[] = []
  const dial = (host: string, requested: number): Promise<Socket> => {
    dialed.push(`${host}:${requested}`)
    return new Promise((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => resolve(socket))
      socket.once('error', reject)
    })
  }
  return {
    ca, dial, dialed,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}
