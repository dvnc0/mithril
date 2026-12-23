import { readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { parse, stringify } from 'yaml'
import { z } from 'zod'
import { defaultBot, BotConfig, type Bot } from '../shared/bot.ts'
import { BrowserInput, ComputerInput } from '../shared/computer.ts'
import { toYaml, fromYaml } from '../shared/document.ts'
import type { Provider } from '../shared/provider.ts'
import { isOver, withFiles, type RunReport } from '../shared/report.ts'
import { ROOT, startApp, type Client } from './client.ts'

/** Something to look at. The command line saves it to a file; MCP shows it. */
export class Picture {
  readonly text: string
  readonly jpeg: Uint8Array
  constructor(text: string, jpeg: Uint8Array) {
    this.text = text
    this.jpeg = jpeg
  }
}

export type Operation = {
  /** Two words for the command line, joined with _ for MCP. */
  name: string
  about: string
  input: z.ZodObject
  /** Inputs that need no flag on the command line, in order. */
  positional: string[]
  kind: 'read' | 'write' | 'destroy'
  run: (client: Client, input: Record<string, unknown>) => Promise<unknown>
}

const operation = <Shape extends z.ZodRawShape>(
  name: string,
  about: string,
  kind: Operation['kind'],
  shape: Shape,
  positional: (keyof Shape & string)[],
  run: (client: Client, input: z.output<z.ZodObject<Shape>>) => Promise<unknown>,
): Operation => ({ name, about, kind, input: z.strictObject(shape), positional, run: run as Operation['run'] })

const BotRef = z.string().describe('The bot, by name or id')
const RunRef = z.string().describe('The id of the run')
const ProviderRef = z.string().describe('The provider, by name or id')
const Wait = z.number().min(0).max(600)
const SECRET_FILE = 'Path of a file that holds only the value, so that it stays out of chats and command history. On the command line, - reads piped input'

export const OPERATIONS: Operation[] = [
  operation('app start', 'Opens the Mithril app if it is not running. Everything else needs it running.', 'write', {}, [], (client) => startApp(client)),
  operation('app status', 'Says whether Docker, the bots’ computer image and the keyring are ready.', 'read', {}, [], (client) => client.call('system:status')),
  operation('app build-computer', 'Builds the image for the bots’ computers. Needed once, and after updates. Takes a few minutes.', 'write', {}, [], async (client) => {
    await client.call('system:buildImage')
    return 'Built'
  }),

  operation('bot guide', 'Explains how to write a bot as YAML: kinds of bots, workflow steps, settings, and the full schema. Read this before saving a bot.', 'read', {}, [], async () => guide()),
  operation('bot list', 'Lists the bots and whether they are busy.', 'read', {}, [], async (client) => {
    const [bots, runs, providers] = await Promise.all([client.call('bots:list'), client.call('runs:list'), client.call('providers:list')])
    return bots.map(({ id, config }) => ({
      name: config.name, id, kind: config.kind,
      model: `${nameOf(providers, config.model.providerId)}: ${config.model.modelId}`,
      schedule: config.schedule,
      openRun: runs.find((run) => run.botId === id && !isOver(run))?.id ?? null,
    }))
  }),
  operation('bot get', 'Shows a bot as YAML, ready to change and save again.', 'read', { bot: BotRef }, ['bot'], async (client, { bot }) =>
    toYaml((await findBot(client, bot)).config, await client.call('providers:list')),
  ),
  operation(
    'bot save',
    'Creates a bot from YAML, or replaces an existing one if `bot` is given. The YAML is the whole bot: settings it leaves out get their defaults, so change an existing bot by editing what `bot get` returns.',
    'write',
    {
      file: z.string().optional().describe('Path of the YAML file'),
      yaml: z.string().optional().describe('The YAML itself, instead of a file'),
      bot: BotRef.optional().describe('The existing bot to replace, by name or id. Leave out to create a new one'),
    },
    ['file'],
    async (client, { file, yaml, bot }) => {
      if ((file === undefined) === (yaml === undefined)) throw new Error('Give either a file or the YAML itself')
      const [providers, existing] = await Promise.all([client.call('providers:list'), bot === undefined ? null : findBot(client, bot)])
      const config = readBot(yaml ?? readFileSync(file ?? '', 'utf8'), providers)
      const saved = await client.call('bots:save', { ...(existing && { id: existing.id }), config })
      return { id: saved.id, name: saved.config.name, result: existing ? 'Saved' : 'Created' }
    },
  ),
  operation('bot delete', 'Deletes a bot and all files on its computer. Its run history is kept.', 'destroy', { bot: BotRef }, ['bot'], async (client, { bot }) => {
    const { id, config } = await findBot(client, bot)
    await client.call('bots:delete', id)
    return `Deleted ${config.name}`
  }),
  operation('bot reset-computer', 'Deletes every file on a bot’s computer.', 'destroy', { bot: BotRef }, ['bot'], async (client, { bot }) => {
    const { id, config } = await findBot(client, bot)
    await client.call('bots:resetComputer', id)
    return `Reset the computer of ${config.name}`
  }),

  operation(
    'run start',
    'Gives a bot a task and starts it. The bot works in the background: use `run wait` to hear when it is done or needs a decision, or set waitSec to do both at once. A bot does one run at a time.',
    'write',
    {
      bot: BotRef,
      task: z.string().default('').describe('What the bot should do. For a workflow, its input ({{task}})'),
      files: z.array(z.string()).default([]).describe('Paths of files on this computer to give to the bot'),
      waitSec: Wait.default(0).describe('Seconds to wait for the run to end or need a decision'),
    },
    ['bot', 'task'],
    async (client, { bot, task, files, waitSec }) => {
      const { id } = await findBot(client, bot)
      const uploaded: string[] = []
      for (const path of files) uploaded.push(await client.call('files:upload', { botId: id, name: basename(path), data: new Uint8Array(readFileSync(path)) }))
      const run = await client.call('runs:start', { botId: id, task: withFiles(task, uploaded) })
      return summary(await client.call('runs:report', { runId: run.id, waitSec }))
    },
  ),
  operation(
    'run wait',
    'Waits until a run ends or needs a decision, then says how it stands. Returns after waitSec even if nothing happened, so call it again for long runs.',
    'read',
    { run: RunRef, waitSec: Wait.default(120).describe('Seconds to wait') },
    ['run'],
    async (client, { run, waitSec }) => summary(await client.call('runs:report', { runId: run, waitSec })),
  ),
  operation('run show', 'Says how a run stands: status, answer, saved files, cost, and decisions it needs.', 'read', { run: RunRef }, ['run'], async (client, { run }) =>
    summary(await client.call('runs:report', { runId: run })),
  ),
  operation('run list', 'Lists runs, newest first.', 'read', { bot: BotRef.optional(), limit: z.number().int().min(1).max(200).default(20) }, [], async (client, { bot, limit }) => {
    const id = bot === undefined ? null : (await findBot(client, bot)).id
    const runs = await client.call('runs:list')
    return runs
      .filter(({ botId }) => id === null || botId === id)
      .slice(0, limit)
      .map((run) => ({ id: run.id, bot: run.botName, status: run.status, reason: run.reason, startedAt: run.startedAt, finishedAt: run.finishedAt, task: run.task.slice(0, 200) }))
  }),
  operation(
    'run log',
    'Shows what happened in a run, step by step: commands, model calls, network requests and decisions. Can also save the whole log as JSON lines.',
    'read',
    {
      run: RunRef,
      last: z.number().int().min(1).max(5000).default(50).describe('How many entries to show, from the end'),
      type: z.string().optional().describe('Only entries whose type starts with this, such as tool, network or step'),
      saveTo: z.string().optional().describe('Path of a file to save the whole log to, instead of showing it'),
    },
    ['run'],
    async (client, { run, last, type = '', saveTo }) => {
      const records = await client.call('runs:events', run)
      if (saveTo !== undefined) {
        writeFileSync(saveTo, records.map((record) => `${JSON.stringify(record)}\n`).join(''), { mode: 0o600, flag: 'wx' })
        return `Saved ${records.length} entries to ${saveTo}`
      }
      return records
        .filter(({ event }) => event.type.startsWith(type))
        .slice(-last)
        .map(({ seq, ts, event }) => (event.type === 'run.started' ? { seq, ts, type: event.type, task: event.task, trigger: event.trigger } : { seq, ts, ...event }))
    },
  ),
  operation('run stop', 'Stops a run, and any run it is waiting on. Also closes a computer opened with `computer open`.', 'write', { run: RunRef }, ['run'], async (client, { run }) => {
    await client.call('runs:stop', run)
    return summary(await client.call('runs:report', { runId: run }))
  }),
  operation('run save-file', 'Saves a file that a run produced to this computer. Never overwrites a file.', 'write', {
    run: RunRef, name: z.string().describe('The file’s name, from `run show`'), saveTo: z.string().optional().describe('Where to save it. The current folder if left out'),
  }, ['run', 'name'], async (client, { run, name, saveTo }) => {
    const { files } = await client.call('runs:report', { runId: run })
    const file = files.findLast((other) => other.name === name)
    if (!file) throw new Error(`That run saved no file called ${name}. It saved: ${files.map((other) => other.name).join(', ') || 'nothing'}`)
    const { name: safeName, data } = await client.call('artifacts:read', { runId: run, hash: file.hash })
    const path = saveTo ?? join(process.cwd(), safeName)
    writeFileSync(path, data, { mode: 0o600, flag: 'wx' })
    return `Saved ${path} (${data.length} bytes)`
  }),
  operation('run picture', 'Shows a screenshot from a run’s log.', 'read', { hash: z.string().describe('The `image` of a tool.result entry in `run log`') }, ['hash'], async (client, { hash }) =>
    new Picture('Screenshot', await client.call('blobs:image', hash)),
  ),
  operation('run allow-site', 'Lets a run reach a site it was refused, for the rest of that run.', 'write', { run: RunRef, site: z.string().describe('Like api.example.com') }, ['run', 'site'], async (client, { run, site }) => {
    await client.call('runs:allowSite', { runId: run, host: site })
    return `Allowed ${site} for this run`
  }),

  operation('approval list', 'Lists the decisions and questions that runs are waiting on.', 'read', {}, [], async (client) => {
    const [approvals, runs] = await Promise.all([client.call('approvals:pending'), client.call('runs:list')])
    return approvals.map(({ id, runId, subject, createdAt }) => ({ id, run: runId, bot: runs.find((run) => run.id === runId)?.botName ?? null, asks: subject, since: createdAt }))
  }),
  operation(
    'approval decide',
    'Approves or denies something a bot asked for, or answers its question. The user set this bot to ask first, so unless they told you how to decide, check with them.',
    'write',
    {
      approval: z.string().describe('The id of the approval'),
      decision: z.enum(['approve', 'deny']).describe('Denying a question or an approval step stops the run'),
      answer: z.string().optional().describe('The answer, when approving a question'),
    },
    ['approval', 'decision'],
    async (client, { approval: id, decision, answer }) => {
      const approval = (await client.call('approvals:pending')).find((other) => other.id === id)
      if (!approval) throw new Error('That is not waiting for a decision. See `approval list`')
      if (approval.subject.kind === 'question' && decision === 'approve' && !answer?.trim()) throw new Error('This is a question, so give an answer')
      await client.call('approvals:decide', { id, approved: decision === 'approve', ...(answer !== undefined && { answer }) })
      return `${decision === 'approve' ? 'Approved' : 'Denied'}. Use \`run wait ${approval.runId}\` to see what happens next`
    },
  ),

  operation(
    'computer open',
    'Opens a bot’s computer without a run, to set it up or look around. Returns a run id for the other computer commands. Close it with `run stop`, since the bot cannot run meanwhile.',
    'write', { bot: BotRef }, ['bot'],
    async (client, { bot }) => {
      const { id } = await client.call('computer:open', (await findBot(client, bot)).id)
      // The computer takes a few seconds to start.
      for (const until = Date.now() + 60_000; Date.now() < until; ) {
        const events = await client.call('runs:events', id)
        if (events.some(({ event }) => event.type === 'user.control')) return { run: id, result: 'The computer is ready' }
        const { run } = await client.call('runs:report', { runId: id })
        if (isOver(run)) throw new Error(run.reason ?? 'The computer did not start')
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      throw new Error(`The computer is slow to start. Check it with: run show ${id}`)
    },
  ),
  operation('computer control', 'Takes control of the computer of a running bot, which waits meanwhile, or hands it back.', 'write', {
    run: RunRef, action: z.enum(['take', 'return']),
  }, ['run', 'action'], async (client, { run, action }) => {
    await client.call('runs:control', { runId: run, taken: action === 'take' })
    return action === 'take' ? 'You have control. The bot waits until you return it' : 'The bot has its computer back'
  }),
  operation('computer launch', 'Opens a program on the screen of a computer you control.', 'write', {
    run: RunRef, app: z.enum(['browser', 'terminal', 'files']),
  }, ['run', 'app'], async (client, { run, app }) => {
    await client.call('computer:launch', { runId: run, app })
    return `Opened ${app}`
  }),
  operation('computer shell', 'Runs a bash command on a bot’s computer that you control. Its files are in /workspace.', 'write', {
    run: RunRef, command: z.string(), timeoutSec: z.number().int().min(1).max(600).default(120),
  }, ['run', 'command'], async (client, { run, command, timeoutSec }) =>
    (await client.call('computer:use', { runId: run, use: { tool: 'shell', input: { command }, timeoutSec } })).text,
  ),
  operation(
    'computer browser',
    'Uses the web browser on a bot’s computer that you control. Returns the page as text, where elements have refs like e12. Actions: open (url), look, click (ref), type (ref, text, submit), select (ref, text), press (text = key), scroll (text = up or down), back.',
    'write', { run: RunRef, ...BrowserInput.shape }, ['run', 'action'],
    async (client, { run, ...input }) => {
      const { ok, text } = await client.call('computer:use', { runId: run, use: { tool: 'browser', input } })
      if (!ok) throw new Error(text)
      return text
    },
  ),
  operation(
    'computer screen',
    'Uses the mouse and keyboard on a bot’s 1280x800 screen that you control, and returns a screenshot. Actions: screenshot, click (x, y, button), double_click, move, drag (x, y, to_x, to_y), type (text), key (text, like ctrl+s), scroll (x, y, direction).',
    'write', { run: RunRef, ...ComputerInput.shape, action: ComputerInput.shape.action.default('screenshot') }, ['run', 'action'],
    async (client, { run, ...input }) => {
      const { ok, text, image } = await client.call('computer:use', { runId: run, use: { tool: 'computer', input } })
      if (!ok || !image) throw new Error(text)
      return new Picture(text, image)
    },
  ),

  operation('memory list', 'Lists what a bot remembers between runs.', 'read', { bot: BotRef }, ['bot'], async (client, { bot }) => client.call('memory:list', (await findBot(client, bot)).id)),
  operation('memory delete', 'Makes a bot forget one memory.', 'destroy', { bot: BotRef, key: z.string() }, ['bot', 'key'], async (client, { bot, key }) => {
    const { id } = await findBot(client, bot)
    if (!(await client.call('memory:list', id)).some((memory) => memory.key === key)) throw new Error(`There is no memory called ${key}`)
    await client.call('memory:delete', { botId: id, key })
    return `Forgot ${key}`
  }),

  operation('provider list', 'Lists the AI providers.', 'read', {}, [], (client) => client.call('providers:list')),
  operation('provider models', 'Lists a provider’s models, with prices per million tokens and abilities where known.', 'read', {
    provider: ProviderRef, search: z.string().default('').describe('Only models whose name contains this'), limit: z.number().int().min(1).max(1000).default(50),
  }, ['provider', 'search'], async (client, { provider, search, limit }) => {
    const { id } = await findProvider(client, provider)
    const found = (await client.call('providers:models', id)).filter((model) => model.id.toLowerCase().includes(search.toLowerCase()))
    return { found: found.length, models: found.slice(0, limit) }
  }),
  operation('provider save', 'Adds an AI provider with an OpenAI-compatible API, or changes one if `provider` is given.', 'write', {
    provider: ProviderRef.optional().describe('The provider to change, by name or id. Leave out to add one'),
    name: z.string().optional(),
    baseUrl: z.string().optional().describe('Like https://openrouter.ai/api/v1'),
    api: z.enum(['chat', 'responses']).optional().describe('Chat Completions (the default) or Responses'),
    keyFile: z.string().optional().describe(`The API key. ${SECRET_FILE}`),
    removeKey: z.boolean().default(false),
  }, [], async (client, { provider, name, baseUrl, api, keyFile, removeKey }) => {
    const existing = provider === undefined ? null : await findProvider(client, provider)
    const apiKey = removeKey ? null : keyFile === undefined ? undefined : client.readSecret(keyFile)
    return client.call('providers:save', {
      ...(existing && { id: existing.id }),
      name: name ?? existing?.name ?? '', baseUrl: baseUrl ?? existing?.baseUrl ?? '', api: api ?? existing?.api ?? 'chat',
      ...(apiKey !== undefined && { apiKey }),
    })
  }),
  operation('provider delete', 'Deletes an AI provider and its key.', 'destroy', { provider: ProviderRef }, ['provider'], async (client, { provider }) => {
    const { id, name } = await findProvider(client, provider)
    await client.call('providers:delete', id)
    return `Deleted ${name}`
  }),
  operation('provider set-price', 'Sets what a model costs, in dollars per million tokens, when the provider does not say.', 'write', {
    provider: ProviderRef, model: z.string(), input: z.number().nonnegative(), output: z.number().nonnegative(),
  }, ['provider', 'model', 'input', 'output'], async (client, { provider, model, input, output }) => {
    await client.call('models:setPrice', { model: { providerId: (await findProvider(client, provider)).id, modelId: model }, input, output })
    return `Set the price of ${model}`
  }),

  operation('secret list', 'Lists the names of secrets and the sites that may receive them, never their values.', 'read', {}, [], (client) => client.call('secrets:list')),
  operation(
    'secret save',
    'Adds a secret that bots can use without seeing it, or changes the one with that name. Do not ask the user to paste a value into a chat: have them put it in a file, or run `mithril secret save` themselves.',
    'write',
    {
      name: z.string().describe('Like GITHUB_TOKEN'),
      hosts: z.array(z.string()).optional().describe('Sites that may receive it, like api.github.com. Can be left out when changing only the value'),
      valueFile: z.string().optional().describe(`${SECRET_FILE}. Can be left out when changing only the sites`),
    },
    ['name'],
    async (client, { name, hosts, valueFile }) => {
      const existing = (await client.call('secrets:list')).find((secret) => secret.name === name)
      return client.call('secrets:save', {
        ...(existing && { id: existing.id }), name, hosts: hosts ?? existing?.hosts ?? [], ...(valueFile !== undefined && { value: client.readSecret(valueFile) }),
      })
    },
  ),
  operation('secret delete', 'Deletes a secret.', 'destroy', { name: z.string() }, ['name'], async (client, { name }) => {
    const secret = findNamed(await client.call('secrets:list'), name, 'secret')
    await client.call('secrets:delete', secret.id)
    return `Deleted ${name}`
  }),

  operation('connection list', 'Lists the connections (MCP servers that bots can use) and their tools.', 'read', {
    schemas: z.boolean().default(false).describe('Include what each tool takes'),
  }, [], async (client, { schemas }) =>
    (await client.call('mcp:list')).map(({ tools, ...server }) => ({
      ...server, tools: tools.map(({ name, description, inputSchema }) => ({ name, description, ...(schemas && { inputSchema }) })),
    })),
  ),
  operation(
    'connection save',
    'Adds a connection to an MCP server for bots to use, or changes the one with that name, and loads its tools. Changing the address or the way to sign in forgets its key.',
    'write',
    {
      name: z.string().describe('Lowercase letters, numbers and -'),
      url: z.string().optional(),
      auth: z.enum(['none', 'key', 'oauth']).optional().describe('No sign-in (the default), an API key, or signing in through the browser'),
      header: z.string().optional().describe('For key: the header that carries it. Authorization if left out'),
      clientId: z.string().optional().describe('For oauth, only if the server needs one'),
      scope: z.string().optional().describe('For oauth, only if the server needs one'),
      secretFile: z.string().optional().describe(`The API key, exactly as the header should carry it, or the OAuth client secret. ${SECRET_FILE}`),
    },
    ['name', 'url'],
    async (client, { name, url, auth, header, clientId, scope, secretFile }) => {
      const existing = (await client.call('mcp:list')).find((server) => server.name === name)
      const type = auth ?? existing?.auth.type ?? 'none'
      const before = existing?.auth.type === type ? existing.auth : { type }
      const given = type === 'key' ? { header } : type === 'oauth' ? { clientId, scope } : {}
      const saved = await client.call('mcp:save', {
        ...(existing && { id: existing.id }), name, url: url ?? existing?.url ?? '',
        auth: { ...before, ...Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined)) },
        ...(secretFile !== undefined && { secret: client.readSecret(secretFile) }),
      })
      if (type === 'oauth' && !saved.signedIn) return { name, result: 'Saved. Sign in next, with `connection sign-in`' }
      const { tools } = await client.call('mcp:loadTools', saved.id)
      return { name, result: 'Saved', tools: tools.map((tool) => tool.name) }
    },
  ),
  operation('connection load-tools', 'Loads a connection’s tools again. Bots only get tools that were loaded.', 'write', { name: z.string() }, ['name'], async (client, { name }) => {
    const { id } = findNamed(await client.call('mcp:list'), name, 'connection')
    return (await client.call('mcp:loadTools', id)).tools.map((tool) => tool.name)
  }),
  operation('connection sign-in', 'Opens the user’s browser so that they can sign in to a connection, and waits until they have.', 'write', { name: z.string() }, ['name'], async (client, { name }) => {
    const { id } = findNamed(await client.call('mcp:list'), name, 'connection')
    const { signedIn, tools } = await client.call('mcp:signIn', id)
    return { signedIn, tools: tools.map((tool) => tool.name) }
  }),
  operation('connection sign-out', 'Forgets the sign-in of a connection.', 'write', { name: z.string() }, ['name'], async (client, { name }) => {
    await client.call('mcp:signOut', findNamed(await client.call('mcp:list'), name, 'connection').id)
    return `Signed out of ${name}`
  }),
  operation('connection delete', 'Deletes a connection and its key or sign-in.', 'destroy', { name: z.string() }, ['name'], async (client, { name }) => {
    await client.call('mcp:delete', findNamed(await client.call('mcp:list'), name, 'connection').id)
    return `Deleted ${name}`
  }),

  operation('log verify', 'Checks that no entry in the log has been changed or removed.', 'read', {}, [], (client) => client.call('audit:verify')),
]

const nameOf = (providers: Provider[], id: string) => providers.find((provider) => provider.id === id)?.name ?? '(deleted provider)'

function findNamed<T extends { id: string; name: string }>(items: T[], ref: string, kind: string): T {
  const found = items.find(({ id, name }) => id === ref || name === ref) ?? items.find(({ name }) => name.toLowerCase() === ref.toLowerCase())
  if (found) return found
  throw new Error(`There is no ${kind} called ${ref}. There ${items.length > 0 ? `is: ${items.map(({ name }) => name).join(', ')}` : 'are none yet'}`)
}

const findProvider = async (client: Client, ref: string) => findNamed(await client.call('providers:list'), ref, 'provider')
const findBot = async (client: Client, ref: string): Promise<Bot> =>
  findNamed((await client.call('bots:list')).map((bot) => ({ ...bot, name: bot.config.name })), ref, 'bot')

/** Fills in the settings a document leaves out, so that a new bot needs only a name, a model and instructions. */
function readBot(text: string, providers: Provider[]): BotConfig {
  const given = z.record(z.string(), z.unknown()).safeParse(parse(text))
  if (!given.success) throw new Error('This is not a bot. See `bot guide`')
  const filled = Object.fromEntries(
    Object.entries(defaultBot()).filter(([key]) => key !== 'model' && key !== 'routing').map(([key, value]) => {
      const mine = given.data[key]
      const isGroup = (item: unknown): item is object => typeof item === 'object' && item !== null && !Array.isArray(item)
      return [key, mine === undefined ? value : isGroup(value) && isGroup(mine) ? { ...value, ...mine } : mine]
    }),
  )
  const { config, missingProvider } = fromYaml(stringify({ ...given.data, ...filled }), providers)
  if (missingProvider !== null) throw new Error(`There is no provider called “${missingProvider}”. There are: ${providers.map(({ name }) => name).join(', ') || 'none yet'}`)
  return config
}

function summary({ run, answer, approvals, files, blockedSites, tokens, costUsd }: RunReport) {
  return {
    run: run.id, bot: run.botName, status: run.status, reason: run.reason,
    ...(approvals.length > 0 && { needsDecision: approvals.map(({ id, runId, subject }) => ({ approval: id, ...(runId !== run.id && { run: runId }), asks: subject })) }),
    answer,
    ...(files.length > 0 && { files: files.map(({ name, size }) => ({ name, size })) }),
    ...(blockedSites.length > 0 && { blockedSites }),
    tokens, costUsd,
  }
}

/** Parts of the README, so that people and programs read the same thing. */
function guide(): string {
  const sections = readFileSync(join(ROOT, 'README.md'), 'utf8').split(/^(?=## )/m)
  const wanted = ['Agents and workflows', 'Workflow steps', 'Bot settings', 'Bots as YAML']
  const text = wanted.map((title) => sections.find((section) => section.startsWith(`## ${title}\n`)) ?? '').join('')
  const schema = z.toJSONSchema(BotConfig, { io: 'input', unrepresentable: 'any' })
  return `${text}## Writing a bot for \`bot save\`

Only \`name\` and \`model\` are required, and \`workflow\` with \`kind: workflow\`. Everything else has a default. Steps need no \`position\`.
A model is \`{ provider: <name from provider list>, modelId: <id from provider models> }\`. Where the schema says \`providerId\`, write \`provider\` with the name.

## JSON schema

${JSON.stringify(schema)}
`
}
