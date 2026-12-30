import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ImageBlock, InvokableTool } from '@strands-agents/sdk'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { EgressProxy } from '../../src/egress/proxy.ts'
import { withPlaceholders } from '../../src/egress/secrets.ts'
import { DockerRuntime } from '../../src/sandbox/docker.ts'
import { codeCommand, httpCommand, readCodeOutput, readHttpOutput, shellCommand } from '../../src/main/steps.ts'
import { BROWSER_COMMAND, readBrowserReply } from '../../src/shared/browser.ts'
import { Step } from '../../src/shared/workflow.ts'
import { createTools } from '../../src/worker/tools.ts'
import { NO_SOFTWARE } from '../../src/shared/software.ts'
import { startUpstream } from '../upstream.ts'

const instance = `d${randomBytes(4).toString('hex')}`
const runtime = new DockerRuntime(instance, join(import.meta.dirname, '../../sandbox-image'))
const egressDir = mkdtempSync(join(tmpdir(), 'mithril-desk-'))
const asked: string[] = []
let proxy: EgressProxy
let upstream: Awaited<ReturnType<typeof startUpstream>>
let box: string
let placeholder: string

const sh = async (command: string) => (await runtime.exec(box, command, { timeoutSec: 20 })).output
const use = async (name: 'browser' | 'computer', input: object) => {
  const tools = createTools(
    ['browser', 'computer'],
    { exec: (command, options) => runtime.exec(box, command, options), host: async () => '', onDelta: () => {}, signal: new AbortController().signal },
    new Map(),
  )
  return (tools.find((tool) => tool.name === name) as InvokableTool<unknown, unknown>).invoke(input)
}
const refOf = (page: unknown, label: RegExp) => {
  const line = String(page).split('\n').find((text) => label.test(text))
  return /\[ref=(\w+)\]/.exec(line ?? '')?.[1] ?? `missing: ${String(page)}`
}

let loopLoads = 0
const busy: string[] = []
const LOOP = `<title>Loop</title><h1>Front page</h1><script>document.body.replaceChildren(); setTimeout(() => location.reload(), 150)</script>`
const PAGE = `<title>Form</title><h1>Order</h1><label>Name <input></label>
<button onclick="document.querySelector('p').textContent = 'Hello ' + document.querySelector('input').value">Greet</button><p></p>
<img src="https://tracker.dev/pixel.png">`

beforeAll(async () => {
  const secrets = withPlaceholders([{ name: 'API_TOKEN', hosts: ['site.dev'], value: 'canary-secret-value' }])
  placeholder = secrets[0]?.placeholder ?? ''
  upstream = await startUpstream(['site.dev'], (request, response) => {
    if (request.url === '/api') {
      response.statusCode = 201
      request.pipe(response.setHeader('x-seen', String(request.headers.authorization === 'Bearer canary-secret-value')))
      return
    }
    if (request.url?.startsWith('/busy')) {
      busy.push(request.url)
      response.statusCode = busy.length < 3 ? 503 : 200
      return void response.end(busy.length < 3 ? 'try later' : '{"ok":true}')
    }
    if (request.url === '/loop') loopLoads++
    response.setHeader('content-type', 'text/html').end(request.url === '/loop' ? LOOP : PAGE)
  })
  proxy = await EgressProxy.start({
    dir: egressDir,
    secrets,
    dial: upstream.dial,
    upstreamCa: upstream.ca,
    policy: {
      network: (host, quiet) => {
        asked.push(`${host} ${quiet ? 'quiet' : 'loud'}`)
        return host === 'site.dev' ? { allow: true } : { allow: false, reason: 'not listed' }
      },
      secret: () => ({ allow: true }),
      logRequest: () => {},
      logSecret: () => {},
    },
  })
  box = await runtime.start({ botId: 'd', runId: 'd', memoryMb: 2048, cpus: 2, egressDir, env: { API_TOKEN: placeholder }, software: NO_SOFTWARE })
}, 60_000)
afterAll(async () => {
  await runtime.removeOrphans()
  await proxy.close()
  upstream.close()
  await runtime.resetWorkspace('d')
})

test('browses a site by reading and acting on elements, with only that site contacted', async () => {
  let page = await use('browser', { action: 'open', url: 'https://site.dev/' })
  expect(page).toContain('Title: Form')
  await use('browser', { action: 'type', ref: refOf(page, /textbox/), text: 'Ada' })
  page = await use('browser', { action: 'look' })
  page = await use('browser', { action: 'click', ref: refOf(page, /button "Greet"/) })
  expect(page).toContain('Hello Ada')
  expect(new Set(upstream.dialed)).toEqual(new Set(['site.dev:443']))
  expect(asked.every((entry) => entry.endsWith('quiet'))).toBe(true)
  expect([...new Set(asked)].sort()).toEqual(['site.dev quiet', 'tracker.dev quiet'])
})

test('a page that keeps reloading itself is stopped and stays readable', async () => {
  const page = await use('browser', { action: 'open', url: 'https://site.dev/loop' })
  expect(page).toContain('kept reloading itself')
  expect(page).toContain('Front page')
  const settled = loopLoads
  await sh('sleep 2')
  expect(await use('browser', { action: 'look' })).toContain('Front page')
  expect(loopLoads).toBe(settled)
  expect(settled).toBeLessThanOrEqual(4)
  // Scripts work again on the next page.
  const form = await use('browser', { action: 'open', url: 'https://site.dev/' })
  expect(await use('browser', { action: 'click', ref: refOf(form, /button "Greet"/) })).toContain('Hello')
})

test('the browser runs with its own sandbox on', async () => {
  await use('browser', { action: 'look' })
  const commands = await sh('ps -C chromium -o args=')
  expect(commands).toContain('--type=renderer')
  expect(commands).not.toContain('--no-sandbox')
  const namespaces = await sh('for p in $(ps -C chromium -o pid=,args= | grep type=renderer | cut -c1-8); do readlink /proc/$p/ns/user; done | sort -u; echo; readlink /proc/self/ns/user')
  const [renderers, own] = namespaces.trim().split('\n\n')
  expect(renderers).toMatch(/^user:/)
  expect(renderers).not.toContain(own)
})

test('a failed action explains itself and shows the page', async () => {
  await expect(use('browser', { action: 'click', ref: 'e9999' })).rejects.toThrow(/action failed[\s\S]*Page:/)
  await expect(use('browser', { action: 'open', url: 'https://unlisted.dev/' })).rejects.toThrow(/action failed/)
}, 40_000)

test('controls the desktop and returns screenshots', async () => {
  const [, image] = (await use('computer', { action: 'click', x: 640, y: 780 })) as [unknown, ImageBlock]
  if (image.source.type !== 'imageSourceBytes') throw new Error('Expected image data')
  expect(Buffer.from(image.source.bytes).subarray(0, 3).toString('hex')).toBe('ffd8ff')
  await use('computer', { action: 'type', text: "it's $(touch /tmp/pwned)" })
  expect(await sh('ls /tmp/pwned 2>&1')).toContain('No such file')
})

test('the empty screen shows a background, and the file manager opens', async () => {
  // The browser covers the screen, so look at what is drawn behind the windows.
  const colours = await sh(`xprop -root 2>/dev/null | grep -c _XROOTPMAP_ID; pgrep -c Xvnc`)
  expect(colours.trim().split('\n')[0]).toBe('1')
  await sh('setsid pcmanfm --no-desktop /workspace >/dev/null 2>&1 &')
  await expect.poll(() => sh('xdotool search --onlyvisible --class pcmanfm | wc -l'), { timeout: 10_000 }).not.toBe('0\n')
  await sh('pkill pcmanfm')
})

test('streams the screen without opening a port', async () => {
  const connection = runtime.openDesktop(box)
  const greeting = await new Promise<string>((resolve) => connection.onData((data) => resolve(data.toString())))
  connection.close()
  expect(greeting).toBe('RFB 003.008\n')
})

test('workflow commands and requests work in the container, with earlier output kept inert', async () => {
  const nasty = `"; touch /tmp/pwned; $(touch /tmp/pwned) '\n`
  const scope = new Map([['a.output', nasty]])
  const echo = shellCommand('printf "%s|" "{{a.output}}"; printf %s \'{{a.output}}\' | wc -c', scope, new Map())
  const shown = await runtime.exec(box, echo.command, { timeoutSec: 20, stdin: echo.stdin })
  expect(shown.output).toContain(`${nasty}|`)
  const step = Step.parse({ id: 'h', type: 'http', method: 'POST', url: 'https://site.dev/api', headers: { Authorization: 'Bearer {{secrets.API_TOKEN}}' }, body: '{{a.output}}' })
  if (step.type !== 'http') throw new Error('Unexpected step')
  const work = httpCommand(step, (text) => text.replace('{{secrets.API_TOKEN}}', placeholder).replace('{{a.output}}', () => nasty))
  const { output } = await runtime.exec(box, work.command, { timeoutSec: 20, stdin: work.stdin })
  expect(readHttpOutput(output)).toEqual({ output: nasty, status: '201' })
  expect(await sh('ls /tmp/pwned 2>&1')).toContain('No such file')
})

test('uploads arrive, odd names included, and cannot follow links out of the computer', async () => {
  const name = `it's a "file" $(id).txt`
  await runtime.upload('d', name, Buffer.from('content'))
  expect(await sh('cat uploads/*.txt')).toBe('content')
  expect((await runtime.readFile(box, `uploads/${name}`, 100)).toString()).toBe('content')
  await sh('ln -s /etc/hostname /workspace/link')
  expect((await runtime.readFile(box, 'link', 100)).toString()).toBe('bot\n')
  await expect(runtime.readFile(box, '/dev/zero', 1000)).rejects.toThrow(/larger than/)
  await expect(runtime.readFile(box, 'missing', 100)).rejects.toThrow(/No such file/)
})

const runCode = async (code: string, scope = new Map<string, string>()) => {
  const { command, stdin } = codeCommand(code, scope)
  const { output, exitCode } = await runtime.exec(box, command, { timeoutSec: 20, stdin })
  return { exitCode, output: readCodeOutput(output) }
}

test('a code step runs TypeScript on earlier output, as data', async () => {
  const nasty = '`; process.exit(9) //\n${1}'
  const scope = new Map([['task', 'Ada'], ['first-step.output', nasty]])
  const typed = `interface Out { who: string; text?: string }\nconst out: Out = { who: task, text: steps['first-step']?.output }\nconsole.log('noise')\nreturn out`
  const done = await runCode(typed, scope)
  expect(JSON.parse(done.output)).toEqual({ who: 'Ada', text: nasty })
  expect(await runCode(`console.log('only printed')`)).toEqual({ exitCode: 0, output: 'only printed' })
  expect((await runCode(`import { hostname } from 'node:os'\nexport default () => hostname()`)).output).toBe('bot')
})

test('an error in a code step gives the line, and leaves nothing behind', async () => {
  const { exitCode, output } = await runCode('const a = 1\nthrow new Error("no luck")')
  expect(exitCode).toBe(1)
  expect(output).toContain('no luck')
  expect(output).toMatch(/line:2/)
  expect(await sh('ls -d /tmp/step-* 2>/dev/null | wc -l')).toContain('0')
})

test('code reaches only allowed sites, and never sees the secret', async () => {
  const send = `const r = await fetch('https://site.dev/api', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.API_TOKEN } })\nreturn [r.headers.get('x-seen'), process.env.API_TOKEN]`
  const [seen, token] = JSON.parse((await runCode(send)).output) as string[]
  expect(seen).toBe('true')
  expect(token).toBe(placeholder)
  expect((await runCode(`return (await fetch('https://unlisted.dev/').then((r) => r.status, () => 'blocked'))`)).output).toMatch(/blocked|403/)
})

test('an API step escapes its query, and sends one request for each try', async () => {
  const step = Step.parse({ id: 'a', type: 'http', url: 'https://site.dev/busy', query: { q: '{{task}}' }, retries: 2 }) as Extract<Step, { type: 'http' }>
  const { command, stdin } = httpCommand(step, (text) => text.replace('{{task}}', 'a&b=c d'))
  const send = async () => readHttpOutput((await runtime.exec(box, command, { timeoutSec: 25, stdin })).output)
  expect(await send()).toEqual({ output: 'try later', status: '503' })
  expect(busy).toHaveLength(1)
  await send()
  expect(await send()).toEqual({ output: '{"ok":true}', status: '200' })
  expect(new URL(busy[0] ?? '', 'https://site.dev').searchParams.get('q')).toBe('a&b=c d')
})

test('browser steps find things by the words on the page', async () => {
  const act = async (action: object) => readBrowserReply((await runtime.exec(box, BROWSER_COMMAND, { timeoutSec: 30, stdin: JSON.stringify(action), maxOutput: 400_000 })).output)
  await act({ action: 'open', url: 'https://site.dev/' })
  await act({ action: 'type', name: 'Name', text: 'Grace' })
  expect((await act({ action: 'click', name: 'Greet' })).text).toContain('Hello Grace')
  expect(await act({ action: 'click', name: 'Nowhere' })).toMatchObject({ ok: false, text: expect.stringContaining('Nothing on the page is called') })
})
