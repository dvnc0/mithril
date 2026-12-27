import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { EgressProxy } from '../../src/egress/proxy.ts'
import { withPlaceholders } from '../../src/egress/secrets.ts'
import { DockerRuntime } from '../../src/sandbox/docker.ts'
import { codeCommand } from '../../src/main/steps.ts'
import { NO_SOFTWARE } from '../../src/shared/software.ts'
import { startUpstream } from '../upstream.ts'

const instance = `t${randomBytes(4).toString('hex')}`
const runtime = new DockerRuntime(instance, join(import.meta.dirname, '../../sandbox-image'))
const VALUE = 'canary-secret-value'
const [token] = withPlaceholders([{ name: 'API_TOKEN', hosts: ['api.bound.dev'], value: VALUE }])
if (!token) throw new Error('unreachable')
const egressDir = mkdtempSync(join(tmpdir(), 'mithril-sbx-'))
const env = { API_TOKEN: token.placeholder }
let proxy: EgressProxy
let upstream: Awaited<ReturnType<typeof startUpstream>>
const spec = (id: string) => ({ botId: id, runId: `${id}run`, memoryMb: 256, cpus: 1, egressDir, env, software: NO_SOFTWARE })
let a: string
let b: string

const sh = (box: string, command: string, timeoutSec = 20) => runtime.exec(box, command, { timeoutSec })

beforeAll(async () => {
  upstream = await startUpstream(['api.bound.dev'], (request, response) => {
    const ok = request.headers.authorization === `Bearer ${VALUE}`
    response.end(`${ok ? 'authenticated' : 'refused'}; you sent ${request.headers.authorization}`)
  })
  proxy = await EgressProxy.start({
    dir: egressDir,
    secrets: [token],
    dial: upstream.dial,
    upstreamCa: upstream.ca,
    policy: {
      network: (host) => (host === 'api.bound.dev' ? { allow: true } : { allow: false, reason: 'not listed' }),
      secret: () => ({ allow: true }),
      logRequest: () => {},
      logSecret: () => {},
    },
  })
  ;[a, b] = await Promise.all([runtime.start(spec('a')), runtime.start(spec('b'))])
}, 60_000)
afterAll(async () => {
  await runtime.removeOrphans()
  await proxy.close()
  upstream.close()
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
      expect((await sh(a, `curl -sS -m 4 -f ${target}`)).exitCode).not.toBe(0)
      expect((await sh(a, `curl -sS -m 4 --noproxy '*' ${target}`)).exitCode).not.toBe(0)
    }
  })

  test('uses a secret it cannot see', async () => {
    const curl = await sh(a, 'curl -sS -H "Authorization: Bearer $API_TOKEN" https://api.bound.dev/')
    expect(curl.output).toMatch(/^authenticated; you sent Bearer \*+$/)
    const python = await sh(a, `python3 -c "
import os, urllib.request as r
print(r.urlopen(r.Request('https://api.bound.dev/', headers={'Authorization': 'Bearer ' + os.environ['API_TOKEN']})).read().decode())"`)
    expect(python.output).toMatch(/^authenticated/)
    const search = await sh(a, `V=canary-secret; grep -rl "$V-value" /workspace /tmp /run/mithril /proc/1/environ /proc/self/environ 2>/dev/null`)
    expect(search.output).toBe('')
  })

  test('is refused other sites, with an explanation', async () => {
    const { output, exitCode } = await sh(a, 'curl -sS -v https://unlisted.dev/ 2>&1')
    expect(exitCode).not.toBe(0)
    expect(output).toContain('403')
  })

  test('cannot replace the proxy socket or its certificates', async () => {
    expect((await sh(a, 'rm -f /run/mithril/egress.sock')).output).toContain('Read-only file system')
    expect((await sh(a, 'echo x > /run/mithril/ca.pem')).output).toContain('Read-only file system')
  })

  test('can use namespaces for the browser sandbox but not to mount anything', async () => {
    expect((await sh(a, 'unshare --user --map-root-user true')).exitCode).toBe(0)
    expect((await sh(a, 'unshare --user --map-root-user --mount true')).output).toContain('Operation not permitted')
    expect((await sh(a, 'unshare --user --map-root-user --uts true')).output).toContain('Operation not permitted')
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

test('files are measured, archived and put back without leaving the container’s limits', async () => {
  const ids = ['m', 'n']
  const dir = mkdtempSync(join(tmpdir(), 'mithril-archive-'))
  try {
    await Promise.all(ids.map((id) => runtime.upload(id, 'a file.txt', Buffer.from(id.repeat(3_000_000)))))
    expect(await runtime.computers()).toEqual(expect.arrayContaining(ids))
    const sizes = await runtime.diskUse(ids)
    for (const id of ids) expect(sizes.get(id)).toBeGreaterThan(2_900_000)
    const archive = join(dir, 'm.tar.gz')
    expect(await runtime.exportFiles('m', archive)).toBe(true)
    await runtime.resetWorkspace('m')
    expect(await runtime.computers()).not.toContain('m')
    await runtime.importFiles('m', archive)
    const box = await runtime.start(spec('m'))
    expect((await sh(box, 'head -c 3 "uploads/a file.txt"; stat -c %u uploads; mkdir locked; touch locked/x; chmod 000 locked')).output).toBe('mmm1000\n')
    await runtime.stop(box)
    // What cannot be read is reported, and the rest is still copied.
    expect(await runtime.exportFiles('m', join(dir, 'again.tar.gz'))).toBe(false)
    writeFileSync(join(dir, 'bad'), 'not an archive')
    await expect(runtime.importFiles('n', join(dir, 'bad'))).rejects.toThrow('Could not put back')
  } finally {
    await Promise.all(ids.map((id) => runtime.resetWorkspace(id)))
    rmSync(dir, { recursive: true })
  }
}, 40_000)

test('a bot can come with its own software, which is shared by nobody else and removed when unused', async () => {
  const software = { apt: ['tree'], pip: ['six==1.17.0'], npm: ['is-number@7.0.0'] }
  let box: string | null = null
  try {
    expect(await runtime.hasSoftware(software)).toBe(false)
    await runtime.install(software)
    expect(await runtime.hasSoftware(software)).toBe(true)
    box = await runtime.start({ ...spec('s'), software })
    const step = codeCommand(`const { default: isNumber } = await import('is-number')\nreturn isNumber('5')`, new Map())
    const [used, code, plain] = await Promise.all([
      sh(box, 'tree --version | head -1; python3 -c "import six; print(six.__version__)"; id -u; touch /opt/software/x || echo read-only'),
      runtime.exec(box, step.command, { timeoutSec: 20, ...(step.stdin !== undefined && { stdin: step.stdin }) }),
      sh(a, 'which tree npm pip'),
    ])
    expect(used.output).toMatch(/^tree v[^\n]*\n1\.17\.0\n1000\n[^]*read-only/)
    expect(code.output).toContain('true')
    expect(plain.output).toBe('/usr/local/bin/npm\n/usr/bin/pip\n')
    await expect(runtime.install({ apt: ['no-such-package-here'], pip: [], npm: [] })).rejects.toThrow(/Unable to locate package no-such-package-here/)
  } finally {
    if (box) await runtime.stop(box)
    await runtime.forgetSoftware([])
    await runtime.resetWorkspace('s')
  }
  expect(await runtime.hasSoftware(software)).toBe(false)
}, 180_000)

test('a bot can read its reference files, but not change them', async () => {
  const referenceDir = join(mkdtempSync(join(tmpdir(), 'mithril-ref-')), 'reference')
  mkdirSync(referenceDir)
  writeFileSync(join(referenceDir, 'my api.md'), 'GET /owls\nGET /mice\n')
  chmodSync(referenceDir, 0o755)
  chmodSync(join(referenceDir, 'my api.md'), 0o644)
  const box = await runtime.start({ ...spec('c'), runId: 'refrun', referenceDir })
  try {
    expect((await sh(box, 'grep -n mice /reference/*')).output).toBe('2:GET /mice\n')
    const { output } = await sh(box, 'echo x > "/reference/my api.md"; rm -f "/reference/my api.md"; touch /reference/new; ls /reference')
    expect(output.match(/Read-only file system/g)).toHaveLength(3)
    expect(output).toMatch(/my api\.md\n$/)
  } finally {
    await runtime.stop(box)
    rmSync(join(referenceDir, '..'), { recursive: true })
  }
}, 30_000)
