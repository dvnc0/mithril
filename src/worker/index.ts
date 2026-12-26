import { DockerRuntime } from '../sandbox/docker.ts'
import { errorMessage } from '../shared/errors.ts'
import type { Delta, WorkerEvent } from '../shared/events.ts'
import type { FromWorker, GateVerdict, ToWorker, WorkerStart } from '../shared/worker.ts'
import { runAgent } from './engine.ts'

const FLUSH_MS = 40

const abort = new AbortController()
const pendingLogs = new Map<number, (event: WorkerEvent) => void>()
const pendingRequests = new Map<number, { resolve: (message: string) => void; reject: (error: Error) => void }>()
const pendingGates = new Map<number, (verdict: GateVerdict) => void>()
let nextId = 1
let buffered: Delta[] = []
let flushTimer: NodeJS.Timeout | null = null

const send = (message: FromWorker) => process.parentPort.postMessage(message)

function flush(): void {
  if (flushTimer) clearTimeout(flushTimer)
  flushTimer = null
  for (const delta of buffered) send({ type: 'delta', delta })
  buffered = []
}

function queueDelta(delta: Delta): void {
  const last = buffered.at(-1)
  const sameSource =
    last?.kind === delta.kind && (last.kind === 'text' || (delta.kind === 'output' && last.toolUseId === delta.toolUseId))
  if (last && sameSource) last.text += delta.text
  else buffered.push({ ...delta })
  flushTimer ??= setTimeout(flush, FLUSH_MS)
}

async function start(message: WorkerStart): Promise<void> {
  const sandbox = new DockerRuntime('worker', '')
  try {
    const outcome = await runAgent(message, {
      signal: abort.signal,
      exec: (command, options) => sandbox.exec(message.container, command, options),
      onDelta: queueDelta,
      keep: (conversation) => {
        flush()
        send({ type: 'conversation', conversation })
      },
      audit: (event, image) =>
        new Promise((resolve) => {
          flush()
          const id = nextId++
          pendingLogs.set(id, resolve)
          send({ type: 'audit', id, event, ...(image !== undefined && { image }) })
        }),
      host: (request) =>
        new Promise((resolve, reject) => {
          const id = nextId++
          pendingRequests.set(id, { resolve, reject })
          send({ type: 'host', id, request })
        }),
      gate: (request) =>
        new Promise((resolve) => {
          const id = nextId++
          pendingGates.set(id, resolve)
          send({ type: 'gate', id, request })
        }),
    })
    flush()
    send(outcome)
  } catch (error) {
    send({ type: 'done', status: 'failed', reason: errorMessage(error) })
  }
}

process.parentPort.on('message', ({ data }: { data: ToWorker }) => {
  if (data.type === 'start') void start(data)
  else if (data.type === 'stop') abort.abort()
  else if (data.type === 'logged') {
    pendingLogs.get(data.id)?.(data.event)
    pendingLogs.delete(data.id)
  } else if (data.type === 'host') {
    const request = pendingRequests.get(data.id)
    if (data.failed) request?.reject(new Error(data.message))
    else request?.resolve(data.message)
    pendingRequests.delete(data.id)
  } else {
    pendingGates.get(data.id)?.(data.verdict)
    pendingGates.delete(data.id)
  }
})
