import { DockerRuntime } from '../sandbox/docker.ts'
import { errorMessage } from '../shared/errors.ts'
import type { Delta } from '../shared/events.ts'
import type { FromWorker, ToWorker, WorkerStart } from '../shared/worker.ts'
import { runAgent } from './engine.ts'

const FLUSH_MS = 40

const abort = new AbortController()
const pendingAcks = new Map<number, () => void>()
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
  const sandbox = new DockerRuntime('worker')
  try {
    const outcome = await runAgent(message, {
      signal: abort.signal,
      exec: (command, options) => sandbox.exec(message.container, command, options),
      onDelta: queueDelta,
      audit: (event) =>
        new Promise((resolve) => {
          flush()
          const id = nextId++
          pendingAcks.set(id, resolve)
          send({ type: 'audit', id, event })
        }),
    })
    flush()
    send({ type: 'done', ...outcome })
  } catch (error) {
    send({ type: 'done', status: 'failed', reason: errorMessage(error) })
  }
}

process.parentPort.on('message', ({ data }: { data: ToWorker }) => {
  if (data.type === 'start') void start(data)
  else if (data.type === 'stop') abort.abort()
  else {
    pendingAcks.get(data.id)?.()
    pendingAcks.delete(data.id)
  }
})
