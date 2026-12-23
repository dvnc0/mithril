import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { request } from 'node:http'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { controlSocket, decode, encode, type ControlChannel } from '../shared/control.ts'
import { errorMessage } from '../shared/errors.ts'
import type { IpcInput, IpcOutputs, IpcResult } from '../shared/ipc.ts'

export const ROOT = resolve(import.meta.dirname, '../..')
const NOT_RUNNING = 'Mithril is not running. Start the app, or run: mithril start'
const START_TIMEOUT_MS = 30_000

/** The same folder Electron picks for the app. */
const dataDir = () => process.env['MITHRIL_DATA_DIR'] ?? join(process.env['XDG_CONFIG_HOME'] || join(homedir(), '.config'), 'mithril')

export type Client = {
  source: 'cli' | 'mcp'
  call<C extends ControlChannel>(channel: C, ...args: undefined extends IpcInput<C> ? [] : [IpcInput<C>]): Promise<IpcOutputs[C]>
  /** Text from a file, so that keys need not appear in arguments. `-` reads what is piped in. */
  readSecret(path: string): string
}

export function createClient(source: Client['source']): Client {
  return {
    source,
    call: async (channel, ...args) => {
      const result = decode(await post(channel, source, encode(args[0] ?? null))) as IpcResult<IpcOutputs[typeof channel]>
      if (!result.ok) throw new Error(result.error)
      return result.value
    },
    readSecret: (path) => {
      if (path === '-' && source === 'mcp') throw new Error('Give the path of a file')
      return readFileSync(path === '-' ? 0 : path, 'utf8').trim()
    },
  }
}

function post(channel: string, source: string, body: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sent = request({ socketPath: controlSocket(dataDir()), method: 'POST', path: `/${channel}`, headers: { 'x-mithril-client': source } }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('error', reject)
      response.on('end', () => resolve(Buffer.concat(chunks).toString()))
    })
    sent.on('error', (error) => {
      const missing = 'code' in error && (error.code === 'ENOENT' || error.code === 'ECONNREFUSED')
      reject(new Error(missing ? NOT_RUNNING : `Lost contact with Mithril: ${errorMessage(error)}`))
    })
    sent.end(body)
  })
}

/** Opens the app, unless it is already open. */
export async function startApp(client: Client): Promise<string> {
  const isUp = () => client.call('system:status').then(() => true, (error: unknown) => {
    if (errorMessage(error) === NOT_RUNNING) return false
    throw error
  })
  if (await isUp()) return 'Mithril is already running'
  if (!existsSync(join(ROOT, 'out/main/index.js'))) throw new Error(`Mithril has not been built. Run this first: cd ${ROOT} && pnpm build`)
  const electron = createRequire(import.meta.url)('electron') as string
  const env = { ...process.env }
  // Set by some programs that are Electron apps themselves. It would turn the app into plain Node.
  delete env['ELECTRON_RUN_AS_NODE']
  const child = spawn(electron, [ROOT, ...(process.env['MITHRIL_DATA_DIR'] ? [`--user-data-dir=${dataDir()}`] : [])], { cwd: ROOT, env, detached: true, stdio: 'ignore' })
  let failure: string | null = null
  child.on('error', (error) => (failure = errorMessage(error)))
  child.on('exit', (code) => (failure = `It closed right away (code ${code}). If Mithril is already open, it is an older version: restart it.`))
  child.unref()
  for (const until = Date.now() + START_TIMEOUT_MS; Date.now() < until; ) {
    if (await isUp()) return 'Mithril is running'
    if (failure) throw new Error(`Mithril did not start. ${failure}`)
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error('Mithril did not start in time')
}
