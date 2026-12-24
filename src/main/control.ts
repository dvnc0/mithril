import { chmodSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import { controlSocket, decode, encode, isControlChannel, isRead } from '../shared/control.ts'
import { errorMessage } from '../shared/errors.ts'
import { Source, type AuditRecord } from '../shared/events.ts'
import { IPC_INPUTS, MAX_UPLOAD_BYTES, type Channel, type IpcResult } from '../shared/ipc.ts'
import type { Dispatch } from './dispatch.ts'
import type { Store } from './store.ts'

const MAX_BODY = MAX_UPLOAD_BYTES * 1.4

type Deps = {
  dataDir: string
  dispatch: Dispatch
  store: Pick<Store, 'append' | 'getApproval' | 'getRun'>
  onRecord: (record: AuditRecord) => void
  /** Something the window shows may have changed. */
  onChanged: () => void
}

/**
 * Lets the `mithril` command and its MCP server do what the window can. It listens on a Unix socket that
 * only this user can open. Bots cannot reach it: their containers never see this folder.
 */
export async function startControl({ dataDir, dispatch, store, onRecord, onChanged }: Deps): Promise<{ close: () => void }> {
  const answer = async (request: IncomingMessage): Promise<IpcResult<unknown>> => {
    const channel = (request.url ?? '').slice(1) as Channel
    if (request.method !== 'POST' || !Object.hasOwn(IPC_INPUTS, channel) || !isControlChannel(channel)) return { ok: false, error: `Unknown request ${channel}` }
    const source = Source.extract(['cli', 'mcp']).safeParse(request.headers['x-mithril-client'])
    if (!source.success) return { ok: false, error: 'Unknown client' }
    const body = await readBody(request)
    // JSON has no `undefined`, so `null` also stands for no input, where a channel takes none.
    const sent = decode(body)
    const input = sent === null && IPC_INPUTS[channel].safeParse(undefined).success ? undefined : sent
    if (isRead(channel)) return dispatch(channel, input, source.data)
    // Only names what is acted on. The input itself can hold keys.
    const target = targetOf(input)
    const runId = [target, target && store.getApproval(target)?.runId].find((id) => id && store.getRun(id)) ?? null
    onRecord(store.append(runId, { type: 'control.used', source: source.data, action: channel, target }))
    const result = await dispatch(channel, input, source.data)
    onChanged()
    return result
  }

  const server = createServer((request, response) => {
    void answer(request)
      .catch((error: unknown): IpcResult<never> => ({ ok: false, error: errorMessage(error) }))
      .then((result) => response.writeHead(200, { 'content-type': 'application/json' }).end(encode(result)))
  })
  const path = controlSocket(dataDir)
  // Left behind by a crash. Only one Mithril can use this folder, so nobody else is listening.
  rmSync(path, { force: true })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(path, resolve))
  chmodSync(path, 0o600)
  return {
    close: () => {
      server.closeAllConnections()
      server.close()
      rmSync(path, { force: true })
    },
  }
}

function targetOf(input: unknown): string | null {
  if (typeof input === 'string') return input.slice(0, 100)
  if (typeof input !== 'object' || input === null) return null
  const fields = input as Record<string, unknown>
  const id = fields['runId'] ?? fields['id'] ?? fields['botId']
  return typeof id === 'string' ? id.slice(0, 100) : null
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > MAX_BODY) throw new Error('Files can be up to 200 MB')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString()
}
