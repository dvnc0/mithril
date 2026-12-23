import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { DockerRuntime } from '../../src/sandbox/docker.ts'

const instance = `t${randomBytes(4).toString('hex')}`
const runtime = new DockerRuntime(instance)
const spec = (id: string) => ({ botId: id, runId: `${id}run`, memoryMb: 256, cpus: 1 })
let a: string
let b: string

const sh = (box: string, command: string, timeoutSec = 20) => runtime.exec(box, command, { timeoutSec })

beforeAll(async () => {
  ;[a, b] = await Promise.all([runtime.start(spec('a')), runtime.start(spec('b'))])
}, 60_000)
afterAll(async () => {
  await runtime.removeOrphans()
  await Promise.all(['a', 'b', 'c'].map((id) => runtime.resetWorkspace(id)))
})

describe.concurrent('bot computer', () => {
  test('runs as an unprivileged user with no capabilities', async () => {
    const { output } = await sh(a, 'id -u; grep -E "CapEff|CapBnd|NoNewPrivs" /proc/self/status')
    expect(output).toMatch(/^1000\n/)
    expect(output).toMatch(/CapBnd:\s+0+\n/)
    expect(output).toMatch(/CapEff:\s+0+\n/)
    expect(output).toMatch(/NoNewPrivs:\s+1/)
  })

  test('has no network beyond loopback', async () => {
    const interfaces = await sh(a, 'ls /sys/class/net')
    expect(interfaces.output.trim()).toBe('lo')
    for (const target of ['https://1.1.1.1', 'http://172.17.0.1', 'http://169.254.169.254']) {
      expect((await sh(a, `curl -sS -m 4 ${target}`)).exitCode).not.toBe(0)
    }
  })

  test('cannot write to the system or see the Docker socket', async () => {
    expect((await sh(a, 'touch /etc/x')).output).toContain('Read-only file system')
    expect((await sh(a, `ls /var/run/docker.sock ${process.env['HOME']}`)).exitCode).not.toBe(0)
  })

  test('cannot see another bot’s files or processes', async () => {
    await sh(a, 'echo private > /workspace/a.txt; (sleep 41.5 >/dev/null 2>&1 &)')
    const { output } = await sh(b, 'ls /workspace; ps -eo args')
    expect(output).not.toContain('a.txt')
    expect(output).not.toContain('sleep 41.5')
  })

  test('has its memory and process limits applied', async () => {
    const inspect = execFileSync('docker', ['inspect', a, '--format', '{{.HostConfig.Memory}} {{.HostConfig.PidsLimit}} {{.HostConfig.NanoCpus}}'])
    expect(inspect.toString().trim()).toBe(`${256 * 1024 * 1024} 512 1000000000`)
  })

  test('a timeout ends the process inside the container', async () => {
    const result = await sh(b, 'echo begin; sleep 42.5', 1)
    expect(result).toMatchObject({ timedOut: true, exitCode: 124 })
    expect(result.output).toContain('begin')
    expect((await sh(b, 'ps -eo args')).output).not.toMatch(/^sleep 42\.5/m)
  })

  test('streams output and reports exit codes', async () => {
    const seen: string[] = []
    const result = await runtime.exec(a, 'echo out; echo err >&2; exit 3', { timeoutSec: 10, onOutput: (text) => seen.push(text) })
    expect(result.exitCode).toBe(3)
    expect(seen.join('')).toMatch(/out/)
    expect(seen.join('')).toMatch(/err/)
  })

  test('files persist between starts until the computer is reset', async () => {
    let box = await runtime.start(spec('c'))
    await sh(box, 'echo kept > note')
    await runtime.stop(box)
    box = await runtime.start(spec('c'))
    expect((await sh(box, 'cat note')).output).toBe('kept\n')
    await runtime.stop(box)
    await runtime.resetWorkspace('c')
    box = await runtime.start(spec('c'))
    expect((await sh(box, 'cat note')).exitCode).not.toBe(0)
  })
})
