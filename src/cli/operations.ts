import { readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { z } from 'zod'
import { BotConfig, type Bot } from '../shared/bot.ts'
import { alwaysStops, describeAhead, foreseen } from '../shared/ahead.ts'
import { BrowserInput, ComputerInput } from '../shared/computer.ts'
import { fromShortYaml, toYaml } from '../shared/document.ts'
import type { Run } from '../shared/events.ts'
import { diffLines } from '../shared/diff.ts'
import { needsUser, visibleIn, type Workspace } from '../shared/workspace.ts'
import { NOTICE_KINDS, NoticeKind, type NoticeSettings } from '../shared/notice.ts'
import type { Provider } from '../shared/provider.ts'
import { addFiles, FileUse, readReference, restoreFiles, shortenFiles } from '../shared/reference.ts'
import { SearchService } from '../shared/search.ts'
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
const WorkspaceRef = z.string().optional()
const OF_BOT = WorkspaceRef.describe('The bot’s workspace, by name or id. Only needed if several have a bot with that name')
const OF_THING = WorkspaceRef.describe('The workspace it belongs to, by name or id. Left out: the one shared by all workspaces')
const RunRef = z.string().describe('The id of the run')
const ProviderRef = z.string().describe('The provider, by name or id')
const Wait = z.number().min(0).max(600)
const SECRET_FILE = 'Path of a file that holds only the value, so that it stays out of chats and command history. On the command line, - reads piped input'

export const OPERATIONS: Operation[] = [
  operation('app start', 'Opens the Mithril app if it is not running. Everything else needs it running.', 'write', {}, [], (client) => startApp(client)),
  operation('app status', 'Says whether Docker, the bots’ computer image and the keyring are ready.', 'read', {}, [], (client) => client.call('system:status')),
  operation('app settings', 'Shows or changes Mithril’s settings: whether it keeps running when its window is closed and starts at login, what bots may cost, how many run at once, and how long files are kept.', 'write', {
    background: z.enum(['on', 'off']).optional().describe('Keep running when the window is closed, so that schedules go on'),
    startAtLogin: z.enum(['on', 'off']).optional().describe('Start in the background at login. Needs background to be on'),
    monthlyCapUsd: z.number().min(0).optional().describe('The most that all bots together may cost in a calendar month, in dollars. 0 for no limit. Only change this if the user asked'),
    maxRunning: z.number().int().min(0).max(100).optional().describe('How many bots may run at once before those with a schedule or trigger wait for their turn. 0 for no limit'),
    keepPicturesDays: z.number().int().min(0).optional().describe('Delete screenshots after this many days. 0 keeps them'),
    keepFilesDays: z.number().int().min(0).optional().describe('Delete files that bots saved or were given after this many days. 0 keeps them'),
  }, [], async (client, { background, startAtLogin, ...limits }) => {
    const now = await client.call('settings:get')
    const changed = Object.fromEntries(Object.entries(limits).flatMap(([key, value]) => (value === undefined ? [] : [[key, value === 0 ? null : value]])))
    if (background === undefined && startAtLogin === undefined && Object.keys(changed).length === 0) return now
    const next = { ...now, ...changed, background: background === undefined ? now.background : background === 'on', startAtLogin: startAtLogin === undefined ? now.startAtLogin : startAtLogin === 'on' }
    if (startAtLogin === 'on' && !next.background) throw new Error('Turn on background too: --background on')
    return client.call('settings:save', next)
  }),
  operation('app overview', 'Shows what all bots are doing: decisions they need, open runs, what runs next, and what went wrong in the last week.', 'read', {}, [], async (client) => {
    const [{ needs, active, upcoming, problems, running, maxRunning }, bots] = await Promise.all([client.call('overview:get'), client.call('bots:list')])
    return {
      running, maxRunning,
      needsDecision: needs.map(({ approval, run }) => ({ approval: approval.id, run: run.id, bot: run.botName, asks: approval.subject, since: approval.createdAt })),
      open: active.map(briefly),
      upcoming: upcoming.map(({ botId, ...rest }) => ({ bot: bots.find(({ id }) => id === botId)?.config.name ?? botId, ...rest })),
      problems: problems.map(briefly),
    }
  }),
  operation('spending show', 'Shows what the bots cost in a month, by bot and by model, and the limit for this month. Calls to models without a known price are counted as unpriced.', 'read', {
    month: z.string().optional().describe('Like 2026-12. This month if left out'),
  }, ['month'], (client, { month }) => client.call('spending:get', month ?? null)),
  operation('storage show', 'Shows how much space stored files, the log and the bots’ computers take, in bytes.', 'read', {}, [], (client) => client.call('storage:get')),
  operation('storage clean', 'Deletes screenshots and saved files that are older than `app settings` says to keep them. Log entries stay.', 'destroy', {}, [], (client) => client.call('storage:clean')),
  operation('storage delete-computer', 'Deletes the files of a computer that no bot uses any more.', 'destroy', { id: z.string().describe('From `storage show`') }, ['id'], async (client, { id }) => {
    await client.call('storage:deleteComputer', id)
    return 'Deleted'
  }),
  operation('backup create', 'Copies everything into a new folder: bots, memory, run history, settings, stored files and the files on the bots’ computers. Secrets stay encrypted with this computer’s keyring. The backup is private.', 'write', {
    folder: z.string().describe('Path of the folder to put it in'),
  }, ['folder'], (client, { folder }) => client.call('backup:create', resolve(folder))),
  operation('backup restore', 'Replaces everything in Mithril with a backup, and closes it. Also replaces the files on the bots’ computers. Schedules and triggers are paused afterwards.', 'destroy', {
    folder: z.string().describe('Path of the backup'),
  }, ['folder'], async (client, { folder }) => {
    await client.call('backup:restore', { folder: resolve(folder), reopen: false })
    return 'Mithril is closing. Open it again with `app start` to use the backup'
  }),
  operation('app build-computer', 'Builds the image for the bots’ computers. Needed once, and after updates. Takes a few minutes.', 'write', {}, [], async (client) => {
    await client.call('system:buildImage')
    return 'Built'
  }),

  operation('workspace list', 'Lists the workspaces. Each holds the bots of one project, with secrets and connections of its own.', 'read', {}, [], async (client) => {
    const [workspaces, bots] = await Promise.all([client.call('workspaces:list'), client.call('bots:list')])
    return workspaces.map((workspace) => ({ ...workspace, bots: bots.filter(({ workspaceId }) => workspaceId === workspace.id).map(({ config }) => config.name) }))
  }),
  operation(
    'workspace save',
    'Adds a workspace, or changes the one with that name. A linked folder holds its bots as YAML files, which can be kept in git: changes go both ways.',
    'write',
    {
      name: z.string(),
      rename: z.string().optional().describe('A new name for it'),
      folder: z.string().optional().describe('Path of the folder to keep its bots in. Bots that are not there yet are written to it right away'),
      unlink: z.boolean().default(false).describe('Stop using the folder. Its files stay'),
      review: z.enum(['risky', 'all']).optional().describe('Which changes to files wait for the user: those that give a bot more access (the default), or all'),
      schedules: z.enum(['on', 'paused']).optional().describe('Whether its bots run on their schedules'),
    },
    ['name'],
    async (client, { name, rename, folder, unlink, review, schedules }) => {
      if (unlink && folder !== undefined) throw new Error('Give a folder or unlink, not both')
      const existing = (await client.call('workspaces:list')).find((workspace) => workspace.name === name)
      return client.call('workspaces:save', {
        ...(existing && { id: existing.id }), name: rename ?? name,
        folder: unlink ? null : folder === undefined ? (existing?.folder ?? null) : resolve(folder),
        review: review ?? existing?.review ?? 'risky', schedulesPaused: schedules === undefined ? (existing?.schedulesPaused ?? false) : schedules === 'paused',
      })
    },
  ),
  operation('workspace delete', 'Deletes an empty workspace. Files in its folder stay.', 'destroy', { name: z.string() }, ['name'], async (client, { name }) => {
    await client.call('workspaces:delete', findNamed(await client.call('workspaces:list'), name, 'workspace').id)
    return `Deleted ${name}`
  }),
  operation('notify show', 'Shows how a workspace reaches the user away from this computer.', 'read', { workspace: z.string().describe('By name or id') }, ['workspace'], async (client, { workspace }) =>
    (await client.call('notices:get', findNamed(await client.call('workspaces:list'), workspace, 'workspace').id)) ?? 'Off'),
  operation(
    'notify set',
    'Sends the user messages about the bots of a workspace, through a tool of a connection or a web request. Texts can hold {{message}}, or its parts {{title}}, {{details}}, {{bot}} and {{workspace}}. What bots ask, answer and report goes there, so the place should be private.',
    'write',
    {
      workspace: z.string().describe('By name or id'),
      on: z.array(NoticeKind).default(['needs', 'failed']).describe(`When to send one. ${Object.entries(NOTICE_KINDS).map(([kind, about]) => `${kind}: ${about}`).join('. ')}`),
      connection: z.string().optional().describe('The connection to send through'),
      tool: z.string().optional().describe('Its tool'),
      input: z.array(z.string()).default([]).describe('What to give the tool, like channel=C0123 and text={{message}}'),
      url: z.string().optional().describe('Instead of a connection: the address to send a web request to. Private parts belong in a secret, written as {{secrets.NAME}}'),
      method: z.enum(['GET', 'POST', 'PUT']).default('POST'),
      header: z.array(z.string()).default([]).describe('For a web request, like "Authorization: Bearer {{secrets.NTFY_TOKEN}}"'),
      body: z.string().default('{{message}}').describe('For a web request. In JSON, placeholders go in quotes'),
      answerTool: z.string().optional().describe('Lets the user answer from there: a tool of the same connection that reads the latest messages. Whoever can write there can then approve what bots ask for, so only turn this on if the user wants it'),
      answerInput: z.array(z.string()).default([]).describe('What to give that tool, like channel=C0123'),
      answerUrl: z.string().optional().describe('The same with a web request: the address to read the latest messages from'),
      answerHeader: z.array(z.string()).default([]).describe('Headers for that request'),
    },
    ['workspace'],
    async (client, { workspace, on, connection, tool, input, url, method, header, body, answerTool, answerInput, answerUrl, answerHeader }) => {
      if ((url === undefined) === (connection === undefined)) throw new Error('Give either a connection and its tool, or a url')
      const via: NoticeSettings['via'] = connection === undefined
        ? { type: 'web', method, url: url ?? '', headers: readPairs(header, ':'), body: method === 'GET' ? '' : body }
        : { type: 'tool', connection, tool: tool ?? '', input: readPairs(input, '=') }
      if (answerTool !== undefined && (answerUrl !== undefined || connection === undefined)) throw new Error('Give an answer tool together with its connection, or an answer url')
      const answers: NoticeSettings['answers'] = answerUrl !== undefined
        ? { type: 'web', method: 'GET', url: answerUrl, headers: readPairs(answerHeader, ':'), body: '' }
        : answerTool === undefined ? null : { type: 'tool', connection: connection ?? '', tool: answerTool, input: readPairs(answerInput, '=') }
      const { id } = findNamed(await client.call('workspaces:list'), workspace, 'workspace')
      return client.call('notices:save', { workspaceId: id, settings: { on, via, answers } })
    },
  ),
  operation('notify test', 'Sends the user a test message.', 'write', { workspace: z.string().describe('By name or id') }, ['workspace'], async (client, { workspace }) => {
    await client.call('notices:test', findNamed(await client.call('workspaces:list'), workspace, 'workspace').id)
    return 'Sent'
  }),
  operation('notify read', 'Looks for the user’s answers right away, acts on them, and shows the start of what was found.', 'write', { workspace: z.string().describe('By name or id') }, ['workspace'], async (client, { workspace }) =>
    client.call('notices:read', findNamed(await client.call('workspaces:list'), workspace, 'workspace').id)),
  operation('notify off', 'Stops sending messages for a workspace.', 'write', { workspace: z.string().describe('By name or id') }, ['workspace'], async (client, { workspace }) => {
    await client.call('notices:save', { workspaceId: findNamed(await client.call('workspaces:list'), workspace, 'workspace').id, settings: null })
    return 'Off'
  }),
  operation('folder status', 'Compares the bots of linked workspaces with their files, and says which changes wait for a decision and why.', 'read', {
    workspace: WorkspaceRef.describe('Only this workspace, by name or id'), all: z.boolean().default(false).describe('Include files that are up to date'),
  }, [], async (client, { workspace, all }) => {
    const [statuses, workspaces] = await Promise.all([client.call('folders:status'), client.call('workspaces:list')])
    const only = workspace === undefined ? null : findNamed(workspaces, workspace, 'workspace').id
    return statuses.filter(({ workspaceId }) => only === null || workspaceId === only).map(({ workspaceId, folder, problem, files }) => ({
      workspace: workspaces.find(({ id }) => id === workspaceId)?.name, folder, ...(problem !== null && { problem }), upToDate: files.filter((file) => !needsUser(file)).length,
      files: files.filter((file) => all || needsUser(file)).map((file) => ({
        file: file.path, bot: file.name, state: file.state, version: file.hash, ...(file.problem !== null && { problem: file.problem }), ...(file.reasons.length > 0 && { reasons: file.reasons }),
        ...(file.state !== 'synced' && file.after !== null && { changes: diffLines(file.before ?? '', file.after).map(({ kind, text }) => `${{ same: ' ', added: '+', removed: '-', gap: ' ' }[kind]} ${text}`).join('\n') }),
      })),
    }))
  }),
  operation(
    'folder resolve',
    'Settles a difference between a bot and its file. Changes wait here because they give a bot more access or clash, so unless the user told you how to decide, check with them.',
    'destroy',
    {
      workspace: z.string().describe('By name or id'),
      file: z.string().describe('The file, as `folder status` names it'),
      use: z.enum(['file', 'app']).describe('Which one wins: the file, or the bot as it is in Mithril. The other is overwritten'),
      version: z.string().optional().describe('The `version` you looked at in `folder status`. Nothing happens if the file has changed since'),
    },
    ['workspace', 'file', 'use'],
    async (client, { workspace, file: path, use, version }) => {
      const { id } = findNamed(await client.call('workspaces:list'), workspace, 'workspace')
      const file = (await client.call('folders:status')).find(({ workspaceId }) => workspaceId === id)?.files.find((other) => other.path === path)
      if (!file || !needsUser(file)) throw new Error(`${path} does not need a decision. See \`folder status\``)
      await client.call('folders:resolve', { workspaceId: id, path, hash: version ?? file.hash, use })
      return use === 'file' ? `${file.name} now follows ${path}` : `${path} now follows ${file.name}`
    },
  ),

  operation('bot guide', 'Explains how to write a bot as YAML: kinds of bots, workflow steps, settings, and the full schema. Read this before saving a bot.', 'read', {}, [], async () => guide()),
  operation('bot list', 'Lists the bots and whether they are busy.', 'read', { workspace: WorkspaceRef.describe('Only this workspace, by name or id') }, [], async (client, { workspace }) => {
    const [bots, runs, providers, workspaces] = await Promise.all([client.call('bots:list'), client.call('runs:list', { open: true }), client.call('providers:list'), client.call('workspaces:list')])
    const only = workspace === undefined ? null : findNamed(workspaces, workspace, 'workspace').id
    return bots.filter(({ workspaceId }) => only === null || workspaceId === only).map(({ id, workspaceId, config, paused }) => ({
      name: config.name, id, workspace: workspaces.find((other) => other.id === workspaceId)?.name, kind: config.kind,
      model: `${nameOf(providers, config.model.providerId)}: ${config.model.modelId}`,
      schedule: config.schedule, trigger: config.trigger, ...(paused && { paused }),
      openRun: runs.find((run) => run.botId === id)?.id ?? null,
    }))
  }),
  operation('bot get', 'Shows a bot as YAML, ready to change and save again.', 'read', {
    bot: BotRef, workspace: OF_BOT,
    shortFiles: z.boolean().default(false).describe('Show the texts of its reference files as “(unchanged)”. They can be long, and `bot save` with `bot` keeps them if you leave that as it is'),
  }, ['bot'], async (client, { bot, workspace, shortFiles }) => {
    const { config } = await findBot(client, bot, workspace)
    return toYaml(shortFiles ? shortenFiles(config) : config, await client.call('providers:list'))
  }),
  operation('bot check-trigger', 'Shows what a bot’s trigger finds right now, without starting the bot. Use it to see whether the trigger works.', 'read', { bot: BotRef, workspace: OF_BOT }, ['bot'], async (client, { bot, workspace }) =>
    client.call('triggers:look', (await findBot(client, bot, workspace)).id)),
  operation(
    'bot save',
    'Creates a bot from YAML, or replaces an existing one if `bot` is given. The YAML is the whole bot: settings it leaves out get their defaults, so change an existing bot by editing what `bot get` returns.',
    'write',
    {
      file: z.string().optional().describe('Path of the YAML file'),
      yaml: z.string().optional().describe('The YAML itself, instead of a file'),
      bot: BotRef.optional().describe('The existing bot to replace, by name or id. Leave out to create a new one'),
      workspace: WorkspaceRef.describe('The bot’s workspace, by name or id. Needed for a new bot if there are several'),
    },
    ['file'],
    async (client, { file, yaml, bot, workspace }) => {
      if ((file === undefined) === (yaml === undefined)) throw new Error('Give either a file or the YAML itself')
      const [providers, existing] = await Promise.all([client.call('providers:list'), bot === undefined ? null : findBot(client, bot, workspace)])
      const config = restoreFiles(readBot(yaml ?? readFileSync(file ?? '', 'utf8'), providers), existing?.config ?? null)
      const saved = await client.call('bots:save', { ...(existing ? { id: existing.id } : { workspaceId: await homeFor(client, workspace) }), config })
      return { id: saved.id, name: saved.config.name, result: existing ? 'Saved' : 'Created' }
    },
  ),
  operation('bot add-files', 'Gives a bot text files to know, such as API docs. They become part of the bot. A file with the same name is replaced.', 'write', {
    bot: BotRef, files: z.array(z.string()).min(1).describe('Paths of text files on this computer'), workspace: OF_BOT,
    use: FileUse.optional().describe('always sends them with every model call, which suits short files that matter every time. lookup puts them on the bot’s computer, where it searches them when needed. Left out: as before for a file that is replaced, and always for a new one'),
  }, ['bot'], async (client, { bot, files, workspace, use }) => {
    const { id, config } = await findBot(client, bot, workspace)
    const added = files.map((path) => readReference(basename(path), readFileSync(path)))
    const saved = await client.call('bots:save', { id, config: { ...config, files: addFiles(config.files, added, (known) => use ?? known?.use ?? 'always') } })
    return { bot: saved.config.name, files: saved.config.files.map((file) => ({ name: file.name, use: file.use })) }
  }),
  operation('bot remove-file', 'Takes a reference file away from a bot.', 'write', {
    bot: BotRef, file: z.string().describe('Its name'), workspace: OF_BOT,
  }, ['bot', 'file'], async (client, { bot, file, workspace }) => {
    const { id, config } = await findBot(client, bot, workspace)
    if (!config.files.some(({ name }) => name === file)) throw new Error(`${config.name} has no reference file called ${file}`)
    await client.call('bots:save', { id, config: { ...config, files: config.files.filter(({ name }) => name !== file) } })
    return `Removed ${file}`
  }),
  operation(
    'bot test',
    'Runs the tests of a bot and says how they went. A test is an example task with what should come of it, kept under `tests` in the bot’s YAML. Tests really do their tasks, on an empty computer: they use the bot’s models, secrets and connections. Use this after changing a bot.',
    'write',
    {
      bot: BotRef, workspace: OF_BOT,
      only: z.array(z.string()).default([]).describe('Names of the tests to run. All of them if left out'),
      waitSec: Wait.default(300).describe('Seconds to wait for the results. Tests go on after that: see `bot test-results`'),
    },
    ['bot'],
    async (client, { bot, workspace, only, waitSec }) => {
      const { id } = await findBot(client, bot, workspace)
      await client.call('tests:run', { botId: id, names: only.length > 0 ? only : null })
      for (const until = Date.now() + waitSec * 1000; ; ) {
        const status = await testStatus(client, id)
        if (status.state !== 'running' || Date.now() >= until) return status
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
    },
  ),
  operation('bot test-results', 'Shows how each test of a bot went last time, and whether the bot has changed since.', 'read', { bot: BotRef, workspace: OF_BOT }, ['bot'], async (client, { bot, workspace }) =>
    testStatus(client, (await findBot(client, bot, workspace)).id)),
  operation(
    'bot try-step',
    'Does one step of a saved workflow by itself, with examples in place of earlier results. The step really happens, on the bot’s own computer.',
    'write',
    {
      bot: BotRef, step: z.string().describe('The id of the step'), workspace: OF_BOT,
      value: z.array(z.string()).default([]).describe('Examples for what the step uses, like task=Hello or fetch.output=42'),
      waitSec: Wait.default(120).describe('Seconds to wait for it'),
    },
    ['bot', 'step'],
    async (client, { bot, step: stepId, workspace, value, waitSec }) => {
      const { id, config } = await findBot(client, bot, workspace)
      const step = config.workflow?.steps.find((other) => other.id === stepId)
      if (config.kind !== 'workflow' || !step) throw new Error(`${config.name} has no step called ${stepId}`)
      const run = await client.call('runs:tryStep', { botId: id, config, step, values: readPairs(value, '=') })
      const report = await client.call('runs:report', { runId: run.id, waitSec })
      const finish = (await client.call('runs:events', run.id)).findLast(({ event }) => event.type === 'step.finished')?.event
      return { ...summary(report), ...(finish?.type === 'step.finished' && { values: finish.values }) }
    },
  ),
  operation('bot delete', 'Deletes a bot and all files on its computer. Its run history is kept.', 'destroy', { bot: BotRef, workspace: OF_BOT }, ['bot'], async (client, { bot, workspace }) => {
    const { id, config } = await findBot(client, bot, workspace)
    await client.call('bots:delete', id)
    return `Deleted ${config.name}`
  }),
  operation('bot duplicate', 'Makes a copy of a bot with the same settings. Its computer, memory and history start empty. A copy with a schedule or trigger is paused until `bot resume`.', 'write', { bot: BotRef, workspace: OF_BOT }, ['bot'], async (client, { bot, workspace }) => {
    const copy = await client.call('bots:duplicate', (await findBot(client, bot, workspace)).id)
    return { id: copy.id, name: copy.config.name, paused: copy.paused }
  }),
  operation('bot pause', 'Stops a bot from starting by itself. It keeps its schedule and trigger, and can still be started. A run that is going on is not stopped.', 'write', { bot: BotRef, workspace: OF_BOT }, ['bot'], async (client, { bot, workspace }) => {
    const { config } = await client.call('bots:pause', { id: (await findBot(client, bot, workspace)).id, paused: true })
    return `${config.name} no longer starts by itself`
  }),
  operation('bot resume', 'Lets a paused bot start by itself again. What its schedule and trigger missed is not made up for.', 'write', { bot: BotRef, workspace: OF_BOT }, ['bot'], async (client, { bot, workspace }) => {
    const { config } = await client.call('bots:pause', { id: (await findBot(client, bot, workspace)).id, paused: false })
    return `${config.name} starts by itself again`
  }),
  operation('bot foresee', 'Says what a bot will probably stop to ask for, from its settings and earlier runs, and what would allow it ahead of time. Useful before giving it a schedule. Only allow things if the user agreed: sites go under network.allow, the rest under always, in the bot’s YAML.', 'read', { bot: BotRef, workspace: OF_BOT }, ['bot'], async (client, { bot, workspace }) => {
    const { id, config, workspaceId } = await findBot(client, bot, workspace)
    const [earlier, servers, secrets] = await Promise.all([client.call('bots:asked', id), client.call('mcp:list'), client.call('secrets:list')])
    return {
      canBeAllowed: foreseen(config, { servers: visibleIn(servers, workspaceId), secrets: visibleIn(secrets, workspaceId) }, earlier).map(describeAhead),
      alwaysStopsAt: alwaysStops(config),
    }
  }),
  operation('bot move', 'Moves a bot to another workspace, along with any bots it is linked to by handoffs.', 'write', {
    bot: BotRef, to: z.string().describe('The workspace to move it to, by name or id'), workspace: OF_BOT,
  }, ['bot', 'to'], async (client, { bot, to, workspace }) => {
    const { id } = await findBot(client, bot, workspace)
    const target = findNamed(await client.call('workspaces:list'), to, 'workspace')
    const moved = await client.call('bots:move', { id, workspaceId: target.id })
    return moved.length > 0 ? `Moved ${moved.map(({ config }) => config.name).join(', ')} to ${target.name}` : `It is already in ${target.name}`
  }),
  operation('bot history', 'Lists earlier versions of a bot, newest first, with what each save changed.', 'read', {
    bot: BotRef, workspace: OF_BOT, limit: z.number().int().min(1).max(100).default(10),
  }, ['bot'], async (client, { bot, workspace, limit }) => {
    const [{ id }, providers] = await Promise.all([findBot(client, bot, workspace), client.call('providers:list')])
    const versions = await client.call('bots:versions', id)
    return versions.slice(0, limit).map(({ seq, savedAt, from, config, tests }, index) => {
      const earlier = versions[index + 1]
      const changes = earlier && diffLines(toYaml(earlier.config, providers), toYaml(config, providers), 0).filter(({ kind }) => kind === 'added' || kind === 'removed')
      return { version: seq, savedAt, ...(from && { from }), ...(tests && { testsPassed: `${tests.passed} of ${tests.total}` }), changes: changes ? changes.map(({ kind, text }) => `${kind === 'added' ? '+' : '-'} ${text}`).join('\n') : 'First version' }
    })
  }),
  operation('bot restore', 'Brings back an earlier version of a bot. The current one stays in its history.', 'write', {
    bot: BotRef, version: z.number().int().positive().describe('The `version` from `bot history`'), workspace: OF_BOT,
  }, ['bot', 'version'], async (client, { bot, version, workspace }) => {
    const { config } = await client.call('bots:restore', { id: (await findBot(client, bot, workspace)).id, seq: version })
    return `Restored ${config.name}`
  }),
  operation('bot reset-computer', 'Deletes every file on a bot’s computer.', 'destroy', { bot: BotRef, workspace: OF_BOT }, ['bot'], async (client, { bot, workspace }) => {
    const { id, config } = await findBot(client, bot, workspace)
    await client.call('bots:resetComputer', id)
    return `Reset the computer of ${config.name}`
  }),

  operation(
    'run start',
    'Gives a bot a task and starts it. The bot works in the background: use `run wait` to hear when it is done or needs a decision, or set waitSec to do both at once. A bot does one run at a time.',
    'write',
    {
      bot: BotRef,
      workspace: OF_BOT,
      task: z.string().default('').describe('What the bot should do. For a workflow, its input ({{task}})'),
      files: z.array(z.string()).default([]).describe('Paths of files on this computer to give to the bot'),
      waitSec: Wait.default(0).describe('Seconds to wait for the run to end or need a decision'),
    },
    ['bot', 'task'],
    async (client, { bot, workspace, task, files, waitSec }) => {
      const { id } = await findBot(client, bot, workspace)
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
  operation('run list', 'Lists runs, newest first.', 'read', { bot: BotRef.optional(), workspace: OF_BOT, limit: z.number().int().min(1).max(200).default(20), search: z.string().optional().describe('Only runs whose bot or task contains this'), before: RunRef.optional().describe('Only runs from before this one, to see more than the last ones') }, [], async (client, { bot, workspace, limit, search, before }) => {
    const runs = await client.call('runs:list', {
      limit, ...(bot !== undefined && { botId: (await findBot(client, bot, workspace)).id }), ...(search !== undefined && { search }), ...(before !== undefined && { before }),
    })
    return runs.map(briefly)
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
        .map(({ seq, ts, event }) => (event.type === 'run.started' ? { seq, ts, type: event.type, task: event.task, trigger: event.trigger } : event.type === 'run.reopened' ? { seq, ts, type: event.type, stepId: event.stepId, by: event.by } : { seq, ts, ...event }))
    },
  ),
  operation(
    'run say',
    'Tells a bot something. If the run is going, the bot reads it before its next step. If an agent’s run is over, the bot goes on with the conversation in a new run, whose id is returned.',
    'write',
    { run: RunRef, text: z.string(), waitSec: Wait.default(0).describe('Seconds to wait for the run to end or need a decision') },
    ['run', 'text'],
    async (client, { run, text, waitSec }) => {
      const { id } = await client.call('runs:say', { runId: run, text })
      return summary(await client.call('runs:report', { runId: id, waitSec }))
    },
  ),
  operation(
    'run continue',
    'Goes on with a workflow run that did not complete, at the step where it ended. Earlier results are kept, and the bot’s current settings are used, so a broken step can be fixed first.',
    'write',
    { run: RunRef, waitSec: Wait.default(0).describe('Seconds to wait for the run to end or need a decision') },
    ['run'],
    async (client, { run, waitSec }) => {
      await client.call('runs:continue', run)
      return summary(await client.call('runs:report', { runId: run, waitSec }))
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
    const [approvals, runs] = await Promise.all([client.call('approvals:pending'), client.call('runs:list', { open: true })])
    return approvals.map(({ id, runId, subject, createdAt }) => ({ id, run: runId, bot: runs.find((run) => run.id === runId)?.botName ?? null, asks: subject, since: createdAt }))
  }),
  operation(
    'approval decide',
    'Approves or denies something a bot asked for, or answers its question. The user set this bot to ask first, so unless they told you how to decide, check with them.',
    'write',
    {
      approval: z.string().describe('The id of the approval'),
      decision: z.enum(['approve', 'deny']).describe('Denying a question stops the run. So does denying an approval step, unless the workflow has a “denied” connection'),
      answer: z.string().optional().describe('The answer, when approving a question. If it lists choices, one of them'),
      always: z.boolean().default(false).describe('Also stop asking for exactly this, by adding it to the bot’s settings. Only if the user said so'),
    },
    ['approval', 'decision'],
    async (client, { approval: id, decision, answer, always }) => {
      if (always && decision === 'deny') throw new Error('Only something you approve can be allowed for good')
      const approval = (await client.call('approvals:pending')).find((other) => other.id === id)
      if (!approval) throw new Error('That is not waiting for a decision. See `approval list`')
      if (approval.subject.kind === 'question' && decision === 'approve' && !answer?.trim()) throw new Error('This is a question, so give an answer')
      await client.call('approvals:decide', { id, approved: decision === 'approve', always, ...(answer !== undefined && { answer }) })
      return `${decision === 'approve' ? 'Approved' : 'Denied'}. Use \`run wait ${approval.runId}\` to see what happens next`
    },
  ),

  operation('idea list', 'Lists what bots suggested for their own setup, with each run’s vote. `seen` stands for a bot’s settings as they are now: `idea accept` needs it.', 'read', {
    bot: BotRef.optional().describe('The bot, by name or id. Left out: all bots'), workspace: OF_BOT,
  }, ['bot'], async (client, { bot, workspace }) => {
    const [bots, found] = await Promise.all([client.call('bots:list'), bot === undefined ? null : findBot(client, bot, workspace)])
    const { bots: seen, ideas } = await client.call('ideas:list', found ? { botId: found.id } : {})
    return seen.filter(({ botId }) => found || ideas.some((idea) => idea.botId === botId)).map(({ botId, seen }) => ({
      bot: bots.find(({ id }) => id === botId)?.config.name ?? botId, seen,
      ideas: ideas.filter((idea) => idea.botId === botId).map(({ id, title, why, change, status, votesFrom, denyReason, decidedAt, decidedBy, version }) => ({
        id, title, status, why, change, votes: votesFrom.map(({ runId, reason }) => ({ run: runId, reason })),
        ...(denyReason !== null && { deniedBecause: denyReason }), ...(decidedBy !== null && { decided: { by: decidedBy, at: decidedAt } }), ...(version !== null && { version }),
      })),
    }))
  }),
  operation(
    'idea accept',
    'Makes the change of a proposed idea to the bot’s settings as they are now, as a new version that `bot restore` can undo. A note is only marked as done. The user decides about ideas, so only do this if they told you to.',
    'write',
    {
      idea: z.string().describe('The id of the idea, from `idea list`'),
      seen: z.number().int().nonnegative().describe('The bot’s `seen` from `idea list`. If the bot changed since, nothing happens'),
      text: z.string().optional().describe('Only for instructions: the text to write in place of the idea’s'),
    },
    ['idea'],
    async (client, { idea, seen, text }) => {
      const { idea: accepted, version } = await client.call('ideas:accept', { id: idea, seen, ...(text !== undefined && { text }) })
      if (version !== null) return `Accepted. The bot’s new version is ${version}, which \`bot history\` shows`
      return accepted.change.kind === 'note' ? 'Accepted as done' : 'Accepted. The bot already had this, so nothing changed'
    },
  ),
  operation('idea deny', 'Turns an open idea down. Bots are told, with the reason, not to suggest it again. The user decides about ideas, so only do this if they told you to.', 'write', {
    idea: z.string().describe('The id of the idea, from `idea list`'), reason: z.string().optional().describe('One line that the bot reads in later runs'),
  }, ['idea'], async (client, { idea, reason }) => {
    await client.call('ideas:deny', { id: idea, ...(reason !== undefined && { reason }) })
    return 'Denied'
  }),
  operation('idea reopen', 'Lets a denied idea collect votes again, starting from none.', 'write', { idea: z.string().describe('The id of the idea, from `idea list`') }, ['idea'], async (client, { idea }) => {
    await client.call('ideas:reopen', { id: idea })
    return 'Reopened'
  }),

  operation(
    'computer open',
    'Opens a bot’s computer without a run, to set it up or look around. Returns a run id for the other computer commands. Close it with `run stop`, since the bot cannot run meanwhile.',
    'write', { bot: BotRef, workspace: OF_BOT }, ['bot'],
    async (client, { bot, workspace }) => {
      const { id } = await client.call('computer:open', (await findBot(client, bot, workspace)).id)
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

  operation('memory list', 'Lists what a bot remembers between runs.', 'read', { bot: BotRef, workspace: OF_BOT }, ['bot'], async (client, { bot, workspace }) => client.call('memory:list', (await findBot(client, bot, workspace)).id)),
  operation('memory save', 'Gives a bot something to remember, or changes what it remembers under that name.', 'write', { bot: BotRef, workspace: OF_BOT, key: z.string().describe('The name of the memory'), value: z.string() }, ['bot', 'key', 'value'], async (client, { bot, workspace, key, value }) => {
    const { id } = await findBot(client, bot, workspace)
    const isKnown = (await client.call('memory:list', id)).some((memory) => memory.key === key)
    await client.call('memory:save', { botId: id, was: isKnown ? key : null, key, value })
    return `${isKnown ? 'Changed' : 'Remembered'} ${key}`
  }),
  operation('memory delete', 'Makes a bot forget one memory.', 'destroy', { bot: BotRef, workspace: OF_BOT, key: z.string() }, ['bot', 'key'], async (client, { bot, workspace, key }) => {
    const { id } = await findBot(client, bot, workspace)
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

  operation('secret list', 'Lists the names of secrets and the sites that may receive them, never their values.', 'read', {}, [], async (client) => {
    const workspaces = await client.call('workspaces:list')
    return (await client.call('secrets:list')).map(({ workspaceId, ...secret }) => ({ ...secret, workspace: scopeName(workspaces, workspaceId) }))
  }),
  operation(
    'secret save',
    'Adds a secret that bots can use without seeing it, or changes the one with that name. Do not ask the user to paste a value into a chat: have them put it in a file, or run `mithril secret save` themselves.',
    'write',
    {
      name: z.string().describe('Like GITHUB_TOKEN'),
      workspace: OF_THING,
      hosts: z.array(z.string()).optional().describe('Sites that may receive it, like api.github.com. Can be left out when changing only the value'),
      valueFile: z.string().optional().describe(`${SECRET_FILE}. Can be left out when changing only the sites`),
    },
    ['name'],
    async (client, { name, workspace, hosts, valueFile }) => {
      const workspaceId = await scopeOf(client, workspace)
      const existing = (await client.call('secrets:list')).find((secret) => secret.name === name && secret.workspaceId === workspaceId)
      return client.call('secrets:save', {
        ...(existing && { id: existing.id }), name, workspaceId, hosts: hosts ?? existing?.hosts ?? [], ...(valueFile !== undefined && { value: client.readSecret(valueFile) }),
      })
    },
  ),
  operation('secret delete', 'Deletes a secret.', 'destroy', { name: z.string(), workspace: OF_THING }, ['name'], async (client, { name, workspace }) => {
    const secret = findScoped(await client.call('secrets:list'), name, 'secret', await scopeOf(client, workspace))
    await client.call('secrets:delete', secret.id)
    return `Deleted ${name}`
  }),

  operation('connection list', 'Lists the connections (MCP servers that bots can use) and their tools.', 'read', {
    schemas: z.boolean().default(false).describe('Include what each tool takes'),
  }, [], async (client, { schemas }) => {
    const workspaces = await client.call('workspaces:list')
    return (await client.call('mcp:list')).map(({ tools, workspaceId, ...server }) => ({
      ...server, workspace: scopeName(workspaces, workspaceId), tools: tools.map(({ name, description, inputSchema }) => ({ name, description, ...(schemas && { inputSchema }) })),
    }))
  }),
  operation(
    'connection save',
    'Adds a connection to an MCP server for bots to use, or changes the one with that name, and loads its tools. Changing the address or the way to sign in forgets its key.',
    'write',
    {
      name: z.string().describe('Lowercase letters, numbers and -'),
      workspace: OF_THING,
      url: z.string().optional(),
      auth: z.enum(['none', 'key', 'oauth']).optional().describe('No sign-in (the default), an API key, or signing in through the browser'),
      header: z.string().optional().describe('For key: the header that carries it. Authorization if left out'),
      clientId: z.string().optional().describe('For oauth, only if the server needs one'),
      scope: z.string().optional().describe('For oauth, only if the server needs one'),
      secretFile: z.string().optional().describe(`The API key, exactly as the header should carry it, or the OAuth client secret. ${SECRET_FILE}`),
    },
    ['name', 'url'],
    async (client, { name, workspace, url, auth, header, clientId, scope, secretFile }) => {
      const workspaceId = await scopeOf(client, workspace)
      const existing = (await client.call('mcp:list')).find((server) => server.name === name && server.workspaceId === workspaceId)
      const type = auth ?? existing?.auth.type ?? 'none'
      const before = existing?.auth.type === type ? existing.auth : { type }
      const given = type === 'key' ? { header } : type === 'oauth' ? { clientId, scope } : {}
      const saved = await client.call('mcp:save', {
        ...(existing && { id: existing.id }), name, workspaceId, url: url ?? existing?.url ?? '',
        auth: { ...before, ...Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined)) },
        ...(secretFile !== undefined && { secret: client.readSecret(secretFile) }),
      })
      if (type === 'oauth' && !saved.signedIn) return { name, result: 'Saved. Sign in next, with `connection sign-in`' }
      const { tools } = await client.call('mcp:loadTools', saved.id)
      return { name, result: 'Saved', tools: tools.map((tool) => tool.name) }
    },
  ),
  operation('connection load-tools', 'Loads a connection’s tools again. Bots only get tools that were loaded.', 'write', { name: z.string(), workspace: OF_THING }, ['name'], async (client, { name, workspace }) => {
    const { id } = findScoped(await client.call('mcp:list'), name, 'connection', await scopeOf(client, workspace))
    return (await client.call('mcp:loadTools', id)).tools.map((tool) => tool.name)
  }),
  operation('connection sign-in', 'Opens the user’s browser so that they can sign in to a connection, and waits until they have.', 'write', { name: z.string(), workspace: OF_THING }, ['name'], async (client, { name, workspace }) => {
    const { id } = findScoped(await client.call('mcp:list'), name, 'connection', await scopeOf(client, workspace))
    const { signedIn, tools } = await client.call('mcp:signIn', id)
    return { signedIn, tools: tools.map((tool) => tool.name) }
  }),
  operation('connection sign-out', 'Forgets the sign-in of a connection.', 'write', { name: z.string(), workspace: OF_THING }, ['name'], async (client, { name, workspace }) => {
    await client.call('mcp:signOut', findScoped(await client.call('mcp:list'), name, 'connection', await scopeOf(client, workspace)).id)
    return `Signed out of ${name}`
  }),
  operation('connection delete', 'Deletes a connection and its key or sign-in.', 'destroy', { name: z.string(), workspace: OF_THING }, ['name'], async (client, { name, workspace }) => {
    await client.call('mcp:delete', findScoped(await client.call('mcp:list'), name, 'connection', await scopeOf(client, workspace)).id)
    return `Deleted ${name}`
  }),

  operation('search show', 'Shows which service bots search the web with.', 'read', {}, [], async (client) => (await client.call('search:get')) ?? 'Off'),
  operation('search set', 'Lets bots search the web, with a service the user has an account for or runs themselves. What bots search for goes to that service.', 'write', {
    service: SearchService.describe('brave and tavily need an API key. searxng is a server of the user’s own'),
    url: z.string().optional().describe('For searxng: its address. It has to allow JSON answers'),
    keyFile: z.string().optional().describe(`The API key. ${SECRET_FILE}. Can be left out to keep the stored one`),
  }, ['service'], (client, { service, url, keyFile }) =>
    client.call('search:save', { service, url: url ?? null, ...(keyFile !== undefined && { key: client.readSecret(keyFile) }) })),
  operation('search test', 'Searches for something, to see whether web search works.', 'read', {}, [], (client) => client.call('search:test')),
  operation('search off', 'Stops bots from searching the web, and forgets the key.', 'write', {}, [], async (client) => {
    await client.call('search:save', null)
    return 'Off'
  }),

  operation('log verify', 'Checks that no entry in the log has been changed or removed.', 'read', {}, [], (client) => client.call('audit:verify')),
]

const briefly = (run: Run) => ({ id: run.id, bot: run.botName, status: run.status, reason: run.reason, startedAt: run.startedAt, finishedAt: run.finishedAt, task: run.task.slice(0, 200) })

const nameOf = (providers: Provider[], id: string) => providers.find((provider) => provider.id === id)?.name ?? '(deleted provider)'

function readPairs(lines: string[], separator: string): Record<string, string> {
  return Object.fromEntries(lines.map((line) => {
    const at = line.indexOf(separator)
    if (at < 1) throw new Error(`Write ${line} as name${separator}value`)
    return [line.slice(0, at).trim(), line.slice(at + 1).trim()]
  }))
}

function findNamed<T extends { id: string; name: string }>(items: T[], ref: string, kind: string): T {
  const found = items.find(({ id, name }) => id === ref || name === ref) ?? items.find(({ name }) => name.toLowerCase() === ref.toLowerCase())
  if (found) return found
  throw new Error(`There is no ${kind} called ${ref}. There ${items.length > 0 ? `is: ${items.map(({ name }) => name).join(', ')}` : 'are none yet'}`)
}

const findProvider = async (client: Client, ref: string) => findNamed(await client.call('providers:list'), ref, 'provider')
async function findBot(client: Client, ref: string, workspace?: string): Promise<Bot> {
  const only = workspace === undefined ? null : await scopeOf(client, workspace)
  const bots = (await client.call('bots:list')).filter(({ workspaceId }) => only === null || workspaceId === only).map((bot) => ({ ...bot, name: bot.config.name }))
  const found = findNamed(bots, ref, 'bot')
  if (found.id !== ref && bots.filter(({ name }) => name === found.name).length > 1) throw new Error(`Several workspaces have a bot called ${found.name}. Say which workspace, or use the bot’s id`)
  return found
}

/** The id of a workspace, or null for what all workspaces share. */
const scopeOf = async (client: Client, workspace: string | undefined): Promise<string | null> =>
  workspace === undefined ? null : findNamed(await client.call('workspaces:list'), workspace, 'workspace').id
const scopeName = (workspaces: Workspace[], id: string | null) => (id === null ? '(shared)' : (workspaces.find((workspace) => workspace.id === id)?.name ?? id))

/** Only looks where it was told to, so that a command cannot hit another project's secret by accident. */
function findScoped<T extends { id: string; name: string; workspaceId: string | null }>(items: T[], ref: string, kind: string, workspaceId: string | null): T {
  const found = items.find(({ id }) => id === ref) ?? items.find((item) => item.workspaceId === workspaceId && item.name === ref)
  if (found) return found
  if (items.some(({ name }) => name === ref)) throw new Error(`${workspaceId === null ? `There is no shared ${kind} called ${ref}, but a workspace has one. Say which workspace` : `That workspace has no ${kind} of its own called ${ref}`}`)
  return findNamed(items.filter((item) => item.workspaceId === workspaceId), ref, kind)
}

/** Where a new bot goes. */
async function homeFor(client: Client, workspace: string | undefined): Promise<string> {
  const workspaces = await client.call('workspaces:list')
  if (workspace !== undefined) return findNamed(workspaces, workspace, 'workspace').id
  const [only, ...others] = workspaces
  if (!only || others.length > 0) throw new Error(`Say which workspace the bot belongs to. There are: ${workspaces.map(({ name }) => name).join(', ')}`)
  return only.id
}

async function testStatus(client: Client, botId: string) {
  const [{ results, queued }, approvals, bots] = await Promise.all([client.call('tests:results', botId), client.call('approvals:pending'), client.call('bots:list')])
  const open = results.find(({ run }) => !isOver(run))?.run
  const needed = open?.status === 'waiting' ? (await client.call('runs:report', { runId: open.id })).approvals : []
  const waiting = approvals.filter(({ id }) => needed.some((other) => other.id === id))
  const names = bots.find(({ id }) => id === botId)?.config.tests.map(({ name }) => name) ?? []
  return {
    state: waiting.length > 0 ? 'needs a decision' : open || queued.length > 0 ? 'running' : 'done',
    ...(waiting.length > 0 && { needsDecision: waiting.map(({ id, subject }) => ({ approval: id, asks: subject })) }),
    tests: names.map((name) => {
      const result = results.find(({ run }) => run.test === name)
      if (queued.includes(name) || !result) return { name, result: queued.includes(name) ? 'waiting for its turn' : 'not run yet' }
      const { run, current } = result
      return {
        name, result: run.verdict ? (run.verdict.passed ? 'passed' : 'not passed') : run.status, run: run.id,
        ...(run.verdict && run.verdict.problems.length > 0 && { problems: run.verdict.problems }),
        ...(!current && { note: 'The bot or the test was changed since' }),
      }
    }),
  }
}

function readBot(text: string, providers: Provider[]): BotConfig {
  const { config, missingProvider } = fromShortYaml(text, providers)
  if (missingProvider !== null) throw new Error(`There is no provider called “${missingProvider}”. There are: ${providers.map(({ name }) => name).join(', ') || 'none yet'}`)
  return config
}

function summary({ run, answer, approvals, files, blockedSites, tokens, costUsd }: RunReport) {
  return {
    run: run.id, bot: run.botName, status: run.status, reason: run.reason,
    ...(run.test !== null && { test: run.test, verdict: run.verdict }),
    ...(approvals.length > 0 && { needsDecision: approvals.map(({ id, runId, subject }) => ({ approval: id, ...(runId !== run.id && { run: runId }), asks: subject })) }),
    answer,
    ...(files.length > 0 && { files: files.map(({ name, size }) => ({ name, size })) }),
    ...(blockedSites.length > 0 && { blockedSites }),
    tokens, costUsd,
  }
}

/** Parts of the README, so that people and programs read the same thing. */
export function guide(root = ROOT): string {
  const sections = readFileSync(join(root, 'README.md'), 'utf8').split(/^(?=## )/m)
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
