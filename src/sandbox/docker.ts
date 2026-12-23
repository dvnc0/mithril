import { execFile, spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { promisify } from 'node:util'
import { errorMessage } from '../shared/errors.ts'
import { BoundedOutput } from './output.ts'
import type { ExecOptions, ExecResult, SandboxRuntime, SandboxSpec } from './runtime.ts'

const run = promisify(execFile)

const OUTPUT_HALF = 15_000
const TIMEOUT_EXIT = 124
const PROXY = 'http://127.0.0.1:3128'
const CA_FILE = '/run/mithril/ca.pem'
const PROXY_ENV = {
  http_proxy: PROXY, https_proxy: PROXY, HTTP_PROXY: PROXY, HTTPS_PROXY: PROXY,
  no_proxy: 'localhost,127.0.0.1', NO_PROXY: 'localhost,127.0.0.1',
  SSL_CERT_FILE: CA_FILE, CURL_CA_BUNDLE: CA_FILE, REQUESTS_CA_BUNDLE: CA_FILE, GIT_SSL_CAINFO: CA_FILE,
  NODE_EXTRA_CA_CERTS: CA_FILE, NODE_USE_ENV_PROXY: '1',
}
/** Time the host allows after the in-container timeout before giving up on the docker client. */
const CLIENT_GRACE_MS = 5_000

export class DockerRuntime implements SandboxRuntime {
  readonly image = 'mithril-sandbox:2'

  /** `instance` keeps separate Mithril installs (such as tests) from removing each other's containers. */
  constructor(private readonly instance: string) {
    if (!/^[a-z0-9]+$/.test(instance)) throw new Error('Invalid instance id')
  }

  async problem(): Promise<string | null> {
    try {
      await run('docker', ['version', '--format', '{{.Server.Version}}'], { timeout: 10_000 })
      return null
    } catch (error) {
      return isNotFound(error) ? 'Docker is not installed or not on PATH.' : `Docker is not responding: ${stderrOf(error)}`
    }
  }

  async imageReady(): Promise<boolean> {
    const { stdout } = await run('docker', ['images', '--quiet', this.image])
    return stdout.trim() !== ''
  }

  async buildImage(contextDir: string): Promise<void> {
    try {
      await run('docker', ['build', '--tag', this.image, contextDir], { maxBuffer: 64 * 1024 * 1024 })
    } catch (error) {
      throw new Error(`Building the sandbox image failed: ${stderrOf(error).slice(-1500)}`)
    }
  }

  async start(spec: SandboxSpec): Promise<string> {
    const name = `mithril-${this.instance}-${spec.runId}`
    const args = [
      'run', '--detach', '--init', '--name', name, '--hostname', 'bot',
      '--label', `mithril.instance=${this.instance}`,
      '--network', 'none',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--read-only',
      '--user', '1000:1000',
      '--pids-limit', '512',
      '--memory', `${spec.memoryMb}m`,
      '--memory-swap', `${spec.memoryMb}m`,
      '--cpus', String(spec.cpus),
      '--tmpfs', '/tmp:rw,nosuid,nodev,size=512m',
      '--log-driver', 'none',
      '--pull', 'never',
      '--mount', `type=volume,source=${this.volume(spec.botId)},target=/workspace`,
      '--mount', `type=bind,source=${spec.egressDir},target=/run/mithril,readonly`,
      ...Object.entries({ ...spec.env, ...PROXY_ENV }).flatMap(([name, value]) => ['--env', `${name}=${value}`]),
      this.image,
    ]
    try {
      await run('docker', args, { timeout: 60_000 })
      return name
    } catch (error) {
      await this.stop(name)
      throw new Error(`Could not start the bot's computer: ${stderrOf(error)}`)
    }
  }

  exec(name: string, command: string, options: ExecOptions): Promise<ExecResult> {
    const { timeoutSec, signal, onOutput } = options
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted()
      // Killing the docker client leaves the process running in the container, so the timeout is
      // enforced inside it. On abort the caller stops the whole container.
      const child = spawn(
        'docker',
        ['exec', '--workdir', '/workspace', name, 'timeout', '--kill-after=2', `${timeoutSec}`, 'bash', '-c', command],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      )
      const output = new BoundedOutput(OUTPUT_HALF)
      const collect = (stream: NodeJS.ReadableStream) => {
        const decoder = new StringDecoder('utf8')
        stream.on('data', (data: Buffer) => {
          const text = decoder.write(data)
          output.append(text)
          onOutput?.(text)
        })
      }
      collect(child.stdout)
      collect(child.stderr)

      let clientTimedOut = false
      const timer = setTimeout(() => {
        clientTimedOut = true
        child.kill('SIGKILL')
      }, timeoutSec * 1000 + CLIENT_GRACE_MS)
      const abort = () => child.kill('SIGKILL')
      signal?.addEventListener('abort', abort, { once: true })
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
      }

      child.on('error', (error) => {
        cleanup()
        reject(error)
      })
      child.on('close', (code) => {
        cleanup()
        if (signal?.aborted) return reject(new Error('Stopped'))
        const exitCode = clientTimedOut ? TIMEOUT_EXIT : (code ?? 1)
        resolve({ exitCode, output: output.toString(), timedOut: exitCode === TIMEOUT_EXIT })
      })
    })
  }

  async stop(name: string): Promise<void> {
    try {
      await run('docker', ['rm', '--force', name], { timeout: 30_000 })
    } catch (error) {
      if (!/no such container/i.test(errorMessage(error))) throw error
    }
  }

  async resetWorkspace(botId: string): Promise<void> {
    await run('docker', ['volume', 'rm', '--force', this.volume(botId)])
  }

  async removeOrphans(): Promise<void> {
    const { stdout } = await run('docker', ['ps', '--all', '--quiet', '--filter', `label=mithril.instance=${this.instance}`])
    const ids = stdout.split('\n').filter(Boolean)
    if (ids.length > 0) await run('docker', ['rm', '--force', ...ids])
  }

  private volume(botId: string): string {
    return `mithril-${this.instance}-ws-${botId}`
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function stderrOf(error: unknown): string {
  if (error instanceof Error && 'stderr' in error && typeof error.stderr === 'string' && error.stderr.trim()) {
    return error.stderr.trim()
  }
  return errorMessage(error)
}
