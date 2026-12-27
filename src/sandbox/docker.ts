import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import type { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { StringDecoder } from 'node:string_decoder'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { errorMessage } from '../shared/errors.ts'
import { REFERENCE_FOLDER } from '../shared/reference.ts'
import { hasSoftware, type Software } from '../shared/software.ts'
import { BoundedOutput } from './output.ts'
import type { DesktopConnection, ExecOptions, ExecResult, SandboxRuntime, SandboxSpec } from './runtime.ts'

const run = promisify(execFile)

const MAX_OUTPUT = 30_000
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
  readonly image = 'mithril-sandbox:6'

  /** `instance` keeps separate Mithril installs (such as tests) from removing each other's containers. */
  constructor(
    private readonly instance: string,
    /** Folder with the image's Dockerfile and seccomp profile. */
    private readonly assetsDir: string,
  ) {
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

  async buildImage(): Promise<void> {
    try {
      await run('docker', ['build', '--tag', this.image, this.assetsDir], { maxBuffer: 64 * 1024 * 1024 })
    } catch (error) {
      throw new Error(`Building the sandbox image failed: ${stderrOf(error).slice(-1500)}`)
    }
  }

  async hasSoftware(software: Software): Promise<boolean> {
    if (!hasSoftware(software)) return true
    const { stdout } = await run('docker', ['images', '--quiet', this.imageWith(software)])
    return stdout.trim() !== ''
  }

  /**
   * Builds an image on top of the usual one. This happens outside the bot's limits, with the internet, so
   * Python packages have to be ready-made and Node packages get no install scripts. Debian's own packages are signed.
   */
  install(software: Software, signal?: AbortSignal): Promise<void> {
    const child = spawn('docker', ['build', '--tag', this.imageWith(software), '--label', `mithril.software=${this.instance}`, '-'], {
      stdio: ['pipe', 'ignore', 'pipe'], ...(signal && { signal }),
    })
    return new Promise((resolve, reject) => {
      let log = ''
      child.stderr.on('data', (text) => (log = `${log}${text}`.slice(-20_000)))
      child.stdin.on('error', () => {})
      child.on('error', reject)
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`Could not install the software for this bot. Check the names under Software. ${buildProblem(log)}`))))
      child.stdin.end(softwareFile(this.image, software))
    })
  }

  async forgetSoftware(needed: Software[]): Promise<void> {
    const keep = new Set(needed.map((software) => this.imageWith(software)))
    const { stdout } = await run('docker', ['images', '--filter', `label=mithril.software=${this.instance}`, '--format', '{{.Repository}}:{{.Tag}}'])
    const unused = stdout.split('\n').filter((name) => name.startsWith(`${this.softwareName()}:`) && !keep.has(name))
    // One that is in use right now stays until the next time.
    for (const name of unused) await run('docker', ['rmi', name]).catch(() => {})
  }

  private softwareName(): string {
    return `mithril-${this.instance}-software`
  }

  private imageWith(software: Software): string {
    if (!hasSoftware(software)) return this.image
    const hash = createHash('sha256').update(softwareFile(this.image, software)).digest('hex').slice(0, 16)
    return `${this.softwareName()}:${hash}`
  }

  async start(spec: SandboxSpec): Promise<string> {
    const name = `mithril-${this.instance}-${spec.runId}`
    const args = [
      'run', '--detach', '--init', '--name', name, '--hostname', 'bot',
      '--label', `mithril.instance=${this.instance}`,
      ...this.confinement(),
      '--shm-size', '512m',
      '--pids-limit', '512',
      '--memory', `${spec.memoryMb}m`,
      '--memory-swap', `${spec.memoryMb}m`,
      '--cpus', String(spec.cpus),
      '--tmpfs', '/tmp:rw,nosuid,nodev,size=512m,mode=1777',
      '--log-driver', 'none',
      '--pull', 'never',
      '--mount', `type=volume,source=${this.volume(spec.botId)},target=/workspace`,
      '--mount', `type=bind,source=${spec.egressDir},target=/run/mithril,readonly`,
      ...(spec.referenceDir === undefined ? [] : ['--mount', `type=bind,source=${spec.referenceDir},target=${REFERENCE_FOLDER},readonly`]),
      ...Object.entries({ ...spec.env, ...PROXY_ENV }).flatMap(([name, value]) => ['--env', `${name}=${value}`]),
      this.imageWith(spec.software),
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
    const { timeoutSec, signal, onOutput, stdin, maxOutput = MAX_OUTPUT } = options
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted()
      // Killing the docker client leaves the process running in the container, so the timeout is
      // enforced inside it. On abort the caller stops the whole container.
      const child = spawn(
        'docker',
        ['exec', ...(stdin === undefined ? [] : ['--interactive']), '--workdir', '/workspace', name, 'timeout', '--kill-after=2', `${timeoutSec}`, 'bash', '-c', command],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      )
      child.stdin.on('error', () => {})
      child.stdin.end(stdin)
      const output = new BoundedOutput(maxOutput / 2)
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

  async readFile(name: string, path: string, maxBytes: number): Promise<Buffer> {
    try {
      const { stdout } = await run('docker', ['exec', '--workdir', '/workspace', name, 'timeout', '60', 'cat', '--', path], {
        encoding: 'buffer',
        maxBuffer: maxBytes,
        timeout: 70_000,
      })
      return stdout
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        throw new Error(`${path} is larger than ${Math.round(maxBytes / 1024 / 1024)} MB`)
      }
      throw new Error(`Could not read ${path}: ${stderrOf(error)}`)
    }
  }

  upload(botId: string, fileName: string, data: Uint8Array): Promise<void> {
    const script = 'mkdir -p /workspace/uploads && cat > "/workspace/uploads/$1"'
    const child = spawn(
      'docker',
      [
        'run', '--rm', '--interactive', '--label', `mithril.instance=${this.instance}`, ...this.confinement(),
        '--memory', '256m', '--pids-limit', '32', '--pull', 'never',
        '--mount', `type=volume,source=${this.volume(botId)},target=/workspace`,
        this.image, 'sh', '-c', script, 'upload', fileName,
      ],
      { stdio: ['pipe', 'ignore', 'pipe'], timeout: 120_000 },
    )
    return new Promise((resolve, reject) => {
      let problem = ''
      child.stderr.on('data', (text) => (problem += text))
      child.stdin.on('error', () => {})
      child.on('error', reject)
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`Could not add ${fileName}: ${problem.trim()}`))))
      child.stdin.end(data)
    })
  }

  openDesktop(name: string): DesktopConnection {
    const child = spawn('docker', ['exec', '--interactive', name, 'socat', '-', 'UNIX-CONNECT:/tmp/mithril/vnc.sock'], {
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    child.stdin.on('error', () => {})
    return {
      send: (data) => void child.stdin.write(data),
      onData: (listener) => void child.stdout.on('data', listener),
      onClose: (listener) => {
        child.on('error', listener)
        child.on('close', listener)
      },
      close: () => void child.kill('SIGKILL'),
    }
  }

  async resetWorkspace(botId: string): Promise<void> {
    await run('docker', ['volume', 'rm', '--force', this.volume(botId)])
  }

  async computers(): Promise<string[]> {
    const prefix = this.volume('')
    const { stdout } = await run('docker', ['volume', 'ls', '--quiet', '--filter', `name=${prefix}`], { timeout: 30_000 })
    return stdout.split('\n').filter((name) => name.startsWith(prefix)).map((name) => name.slice(prefix.length))
  }

  async diskUse(botIds: string[]): Promise<Map<string, number>> {
    if (botIds.length === 0) return new Map()
    const mounts = botIds.flatMap((id, index) => ['--mount', `type=volume,source=${this.volume(id)},target=/measure/${index},readonly`])
    // Folders the bot made unreadable are left out, so this is a guard against accidents.
    const script = 'for d in /measure/*; do du -s --block-size=1 "$d" 2>/dev/null; done; true'
    const { stdout } = await run('docker', [...this.helper(), ...mounts, this.image, 'sh', '-c', script], { timeout: 120_000 })
    return new Map([...stdout.matchAll(/^(\d+)\t\/measure\/(\d+)$/gm)].flatMap(([, bytes, index]) => {
      const id = botIds[Number(index)]
      return id === undefined ? [] : [[id, Number(bytes)] as const]
    }))
  }

  async exportFiles(botId: string, archive: string): Promise<boolean> {
    const code = await this.tar(['--mount', `type=volume,source=${this.volume(botId)},target=/workspace,readonly`], ['-czf', '-'], (child) =>
      pipeline(child.stdout, createWriteStream(archive, { mode: 0o600, flags: 'wx' })))
    // tar says 1 if a file changed while it was read, and 2 if one could not be read.
    if (code > 2) throw new Error(`Could not copy the files of a bot (code ${code})`)
    return code === 0
  }

  async importFiles(botId: string, archive: string): Promise<void> {
    const code = await this.tar(['--interactive', '--mount', `type=volume,source=${this.volume(botId)},target=/workspace`], ['-xzf', '-'], (child) =>
      pipeline(createReadStream(archive), child.stdin))
    if (code !== 0) throw new Error(`Could not put back the files of a bot (code ${code})`)
  }

  /** Archives come from bots, so they are only ever packed and unpacked inside a container. */
  private async tar(options: string[], args: string[], move: (child: ChildProcessByStdio<Writable, Readable, null>) => Promise<void>): Promise<number> {
    const child = spawn('docker', [...this.helper(), ...options, this.image, 'tar', '-C', '/workspace', ...args, ...(args[0] === '-czf' ? ['.'] : [])], { stdio: ['pipe', 'pipe', 'ignore'] })
    const ended = new Promise<number>((resolve, reject) => {
      child.on('error', reject)
      child.on('close', (code) => resolve(code ?? 255))
    })
    try {
      const [code] = await Promise.all([ended, move(child)])
      return code
    } catch (error) {
      child.kill()
      throw error
    }
  }

  /** A short-lived container that only looks after files. */
  private helper(): string[] {
    return ['run', '--rm', '--label', `mithril.instance=${this.instance}`, ...this.confinement(), '--memory', '512m', '--pids-limit', '32', '--log-driver', 'none', '--pull', 'never']
  }

  async removeOrphans(): Promise<void> {
    const { stdout } = await run('docker', ['ps', '--all', '--quiet', '--filter', `label=mithril.instance=${this.instance}`])
    const ids = stdout.split('\n').filter(Boolean)
    if (ids.length > 0) await run('docker', ['rm', '--force', ...ids])
  }

  private confinement(): string[] {
    return [
      '--network', 'none',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      // Docker's default profile, plus the user, PID, and network namespaces Chromium's own sandbox needs.
      '--security-opt', `seccomp=${join(this.assetsDir, 'seccomp.json')}`,
      '--read-only',
      '--user', '1000:1000',
    ]
  }

  private volume(botId: string): string {
    return `mithril-${this.instance}-ws-${botId}`
  }
}

/** The names were checked when the bot was saved, so they are plain words here. */
function softwareFile(image: string, { apt, pip, npm }: Software): string {
  const sorted = (names: string[]) => [...new Set(names)].toSorted().map((name) => `'${name}'`).join(' ')
  return [
    `FROM ${image}`,
    'USER root',
    ...(apt.length > 0 ? [`RUN apt-get update && apt-get install -y --no-install-recommends ${sorted(apt)} && rm -rf /var/lib/apt/lists/*`] : []),
    ...(pip.length > 0 ? [`RUN PIP_USER=0 pip install --no-cache-dir --only-binary :all: ${sorted(pip)}`] : []),
    ...(npm.length > 0 ? [`RUN npm install --prefix /opt/software --no-audit --no-fund --ignore-scripts ${sorted(npm)}`] : []),
    'USER 1000:1000',
    '',
  ].join('\n')
}

/** The lines of a build log that say what went wrong. */
function buildProblem(log: string): string {
  const lines = log.split('\n').map((line) => line.replace(/^#\d+ ([\d.]+ )?/, '').trim())
  const telling = lines.filter((line) => /^(E: |ERROR: |npm error )/.test(line) && !/failed to (build|solve)|process "/.test(line))
  return [...new Set(telling)].slice(0, 5).join(' ') || log.trim().slice(-500)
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
