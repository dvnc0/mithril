import { z } from 'zod'
import { BotConfig, type Bot } from './bot.ts'
import type { Chat } from './chat.ts'
import { ComputerUse } from './computer.ts'
import type { Standing } from './always.ts'
import type { AuditRecord, Memory, Run, RunUpdate, VerifyResult } from './events.ts'
import { DenyReason, EditedText, type Idea, type IdeaList } from './ideas.ts'
import { ModelRef, type ModelInfo } from './model.ts'
import { McpServerInput, type McpServer } from './mcp.ts'
import { NoticeSettings } from './notice.ts'
import type { Overview } from './overview.ts'
import type { Approval } from './policy.ts'
import { ProviderInput, type Provider } from './provider.ts'
import type { RunReport } from './report.ts'
import { SearchInput, type SearchSettings } from './search.ts'
import { SecretInput, type Secret } from './secret.ts'
import { AppSettings } from './settings.ts'
import type { TestResults } from './test.ts'
import type { BackupResult, SpendingReport, StorageReport } from './upkeep.ts'
import { Step } from './workflow.ts'
import { FileName, WorkspaceInput, type BotVersion, type FolderStatus, type Workspace } from './workspace.ts'

const Id = z.string().min(1).max(100)
const Nothing = z.undefined()
const Hash = z.string().regex(/^[0-9a-f]{64}$/)

export const MAX_RUNS_LISTED = 200
export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024

/** Which runs to list. They come newest first. */
export const RunQuery = z.strictObject({
  id: Id.optional(),
  botId: Id.optional(),
  /** Part of the bot's name or the task. */
  search: z.string().max(1000).optional(),
  /** Only runs that are not over. */
  open: z.boolean().optional(),
  /** Only runs from before this one. */
  before: Id.optional(),
  limit: z.number().int().min(1).max(MAX_RUNS_LISTED).default(MAX_RUNS_LISTED),
})
export type RunQuery = z.input<typeof RunQuery>

export const IPC_INPUTS = {
  'overview:get': Nothing,
  'bots:list': Nothing,
  'settings:get': Nothing,
  'settings:save': AppSettings,
  /** A month like 2026-12. Null means this one. */
  'spending:get': z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).nullable(),
  'storage:get': Nothing,
  /** Deletes stored files that are older than the settings allow. */
  'storage:clean': Nothing,
  'storage:deleteComputer': Id,
  'backup:create': z.string().min(1).max(4000),
  /** Closes Mithril. The backup is in use from the next start. */
  'backup:restore': z.strictObject({ folder: z.string().min(1).max(4000), reopen: z.boolean() }),
  'workspaces:list': Nothing,
  'workspaces:save': WorkspaceInput,
  'workspaces:delete': Id,
  'workspaces:chooseFolder': Nothing,
  'notices:get': Id,
  /** Null turns them off. */
  'notices:save': z.strictObject({ workspaceId: Id, settings: NoticeSettings.nullable() }),
  'notices:test': Id,
  'notices:read': Id,
  /** What a bot's trigger finds now. */
  'triggers:look': Id,
  /** Null means all tests. */
  'tests:run': z.strictObject({ botId: Id, names: z.array(z.string().max(80)).min(1).max(50).nullable() }),
  'tests:results': Id,
  'folders:status': Nothing,
  /** Settles a difference between a bot and its file. `hash` is what the user looked at. */
  'folders:resolve': z.strictObject({ workspaceId: Id, path: FileName, hash: Hash.nullable(), use: z.enum(['file', 'app']) }),
  /** A new bot needs a workspace. An existing one stays in its own. */
  'bots:save': z.strictObject({ id: Id.optional(), workspaceId: Id.optional(), config: BotConfig }),
  'bots:move': z.strictObject({ id: Id, workspaceId: Id }),
  /** Whether the bot starts by itself. */
  'bots:pause': z.strictObject({ id: Id, paused: z.boolean() }),
  'bots:duplicate': Id,
  /** What it asked for in earlier runs, as rules that would allow it. */
  'bots:asked': Id,
  'bots:versions': Id,
  'bots:restore': z.strictObject({ id: Id, seq: z.number().int().positive() }),
  'bots:delete': Id,
  'bots:resetComputer': Id,
  'providers:list': Nothing,
  'providers:save': ProviderInput,
  'providers:delete': Id,
  'providers:models': Id,
  'models:info': ModelRef,
  'models:setPrice': z.strictObject({ model: ModelRef, input: z.number().nonnegative(), output: z.number().nonnegative() }),
  'memory:list': Id,
  /** `was` is the name it had before. Null adds a new one. */
  'memory:save': z.strictObject({
    botId: Id, was: z.string().max(200).nullable(),
    key: z.string().trim().min(1, 'Give the memory a name').max(200), value: z.string().min(1, 'Say what the bot should remember').max(50_000),
  }),
  'memory:delete': z.strictObject({ botId: Id, key: z.string() }),
  'mcp:list': Nothing,
  'mcp:save': McpServerInput,
  'mcp:delete': Id,
  'mcp:loadTools': Id,
  'mcp:signIn': Id,
  'mcp:signOut': Id,
  'search:get': Nothing,
  /** Null turns it off. */
  'search:save': SearchInput.nullable(),
  /** Searches for something, to see whether it works. */
  'search:test': Nothing,
  'secrets:list': Nothing,
  'secrets:save': SecretInput,
  'secrets:delete': Id,
  /** Those of one bot, or of all. Oldest first. */
  'ideas:list': z.strictObject({ botId: Id.optional() }),
  /**
   * Makes the change of an idea to the bot's settings as they are now. Only the window can accept one that is not proposed yet.
   * `seen` is the bot's from `ideas:list` when the user looked; if the bot changed since, nothing happens. `text` takes the place of the new text of an idea for instructions.
   */
  'ideas:accept': z.strictObject({ id: Id, seen: z.number().int().nonnegative(), text: EditedText.optional() }),
  /** Of an idea that is still open. The bot is told the reason. */
  'ideas:deny': z.strictObject({ id: Id, reason: DenyReason.optional() }),
  /** Lets a denied idea collect votes again, from none. */
  'ideas:reopen': z.strictObject({ id: Id }),
  'approvals:pending': Nothing,
  'approvals:decide': z.strictObject({ id: Id, approved: z.boolean(), answer: z.string().max(50_000).optional(), /** Also stops asking for this from now on. */ always: z.boolean().default(false) }),
  /** Those of a workspace, newest first. */
  'chats:list': Id,
  'chats:events': Id,
  /** Without a chat, starts one. */
  'chats:say': z.strictObject({ chatId: Id.nullable(), workspaceId: Id, text: z.string().trim().min(1).max(100_000), model: ModelRef }),
  'chats:approve': z.strictObject({ chatId: Id, plan: z.number().int().positive() }),
  'chats:save': z.strictObject({ chatId: Id, draft: z.number().int().positive() }),
  'chats:stop': Id,
  'chats:delete': Id,
  'runs:list': RunQuery,
  'runs:events': Id,
  'runs:report': z.strictObject({ runId: Id, waitSec: z.number().min(0).max(600).default(0) }),
  'runs:start': z.strictObject({ botId: Id, task: z.string().trim().max(100_000) }),
  /** Tells a running bot something, or goes on with the conversation of a run that is over. */
  'runs:say': z.strictObject({ runId: Id, text: z.string().trim().min(1).max(100_000) }),
  /** Goes on with a workflow run that did not complete, at the step where it ended. */
  'runs:continue': Id,
  /** Does one step by itself. `config` may be unsaved. */
  'runs:tryStep': z.strictObject({ botId: Id, config: BotConfig, step: Step, values: z.record(z.string().max(100), z.string().max(200_000)) }),
  'runs:stop': Id,
  'runs:export': Id,
  'runs:control': z.strictObject({ runId: Id, taken: z.boolean() }),
  'runs:allowSite': z.strictObject({ runId: Id, host: z.string().max(253) }),
  'computer:open': Id,
  'computer:launch': z.strictObject({ runId: Id, app: z.enum(['browser', 'terminal', 'files']) }),
  'computer:use': z.strictObject({ runId: Id, use: ComputerUse }),
  'desktop:open': z.strictObject({ runId: Id, viewId: Id }),
  'desktop:send': z.strictObject({ viewId: Id, data: z.instanceof(Uint8Array) }),
  'desktop:close': Id,
  'files:upload': z.strictObject({
    botId: Id,
    name: z.string().min(1).max(255),
    data: z.instanceof(Uint8Array).refine((data) => data.length <= MAX_UPLOAD_BYTES, 'Files can be up to 200 MB'),
  }),
  'artifacts:save': z.strictObject({ runId: Id, hash: Hash }),
  'artifacts:read': z.strictObject({ runId: Id, hash: Hash }),
  'blobs:image': Hash,
  'audit:verify': Nothing,
  'system:openLink': z.string().max(4000),
  'system:help': Nothing,
  'system:copy': z.string().max(10_000),
  'system:status': Nothing,
  'system:buildImage': Nothing,
} as const

export type Channel = keyof typeof IPC_INPUTS

export type SystemStatus = {
  docker: { ok: true } | { ok: false; error: string }
  imageReady: boolean
  vault: { ok: true } | { ok: false; error: string }
}

/** What the help page needs to explain the `mithril` command. */
export type CommandHelp = { cliPath: string; commands: { name: string; usage: string }[] }

export type IpcOutputs = {
  'overview:get': Overview
  'bots:list': Bot[]
  'settings:get': AppSettings
  'settings:save': AppSettings
  'spending:get': SpendingReport
  'storage:get': StorageReport
  'storage:clean': { count: number; bytes: number }
  'storage:deleteComputer': null
  'backup:create': BackupResult
  'backup:restore': null
  'workspaces:list': Workspace[]
  'workspaces:save': Workspace
  'workspaces:delete': null
  /** Null when the user cancelled. */
  'workspaces:chooseFolder': string | null
  'notices:get': NoticeSettings | null
  'notices:save': NoticeSettings | null
  'notices:test': null
  /** Acts on the answers that are there, and gives the start of what was found. */
  'notices:read': string
  'triggers:look': string
  'tests:run': null
  'tests:results': TestResults
  'folders:status': FolderStatus[]
  'folders:resolve': null
  'bots:save': Bot
  /** Every bot that moved: those linked by handoffs move together. */
  'bots:move': Bot[]
  'bots:pause': Bot
  /** The copy. It is paused if it would start by itself. */
  'bots:duplicate': Bot
  'bots:asked': Standing[]
  'bots:versions': BotVersion[]
  'bots:restore': Bot
  'bots:delete': null
  'bots:resetComputer': null
  'providers:list': Provider[]
  'providers:save': Provider
  'providers:delete': null
  'providers:models': ModelInfo[]
  'models:info': ModelInfo | null
  'models:setPrice': null
  'memory:list': Memory[]
  'memory:save': null
  'memory:delete': null
  'mcp:list': McpServer[]
  'mcp:save': McpServer
  'mcp:delete': null
  'mcp:loadTools': McpServer
  'mcp:signIn': McpServer
  'mcp:signOut': McpServer
  'search:get': SearchSettings | null
  'search:save': SearchSettings | null
  'search:test': string
  'secrets:list': Secret[]
  'secrets:save': Secret
  'secrets:delete': null
  'ideas:list': IdeaList
  /** `version` is the one it saved, if any. */
  'ideas:accept': { idea: Idea; version: number | null }
  'ideas:deny': Idea
  'ideas:reopen': Idea
  'approvals:pending': Approval[]
  'approvals:decide': null
  'chats:list': Chat[]
  'chats:events': AuditRecord[]
  'chats:say': Chat
  'chats:approve': Chat
  'chats:save': Bot
  'chats:stop': null
  'chats:delete': null
  'runs:list': Run[]
  'runs:events': AuditRecord[]
  'runs:report': RunReport
  'runs:start': Run
  /** The same run, or a new one that goes on with it. */
  'runs:say': Run
  'runs:continue': Run
  'runs:tryStep': Run
  'runs:stop': null
  /** False when the user cancelled. */
  'runs:export': boolean
  'runs:control': null
  'runs:allowSite': null
  /** A run in which the user, not the bot, uses the bot's computer. */
  'computer:open': Run
  'computer:launch': null
  /** `image` is a JPEG of the screen, for the mouse and keyboard. */
  'computer:use': { ok: boolean; text: string; image: Uint8Array | null }
  'desktop:open': null
  'desktop:send': null
  'desktop:close': null
  /** Where the file ended up on the bot's computer. */
  'files:upload': string
  /** False when the user cancelled. */
  'artifacts:save': boolean
  'artifacts:read': { name: string; data: Uint8Array }
  'blobs:image': Uint8Array
  'audit:verify': VerifyResult
  /** False when the user decided not to open it. */
  'system:openLink': boolean
  'system:help': CommandHelp
  'system:copy': null
  'system:status': SystemStatus
  'system:buildImage': null
}

export type IpcInput<C extends Channel> = z.input<(typeof IPC_INPUTS)[C]>
export type IpcResult<T> = { ok: true; value: T } | { ok: false; error: string }

export type MithrilApi = {
  invoke<C extends Channel>(channel: C, input: IpcInput<C>): Promise<IpcResult<IpcOutputs[C]>>
  onRunUpdate(listener: (update: RunUpdate) => void): () => void
  /** Another program changed bots, providers, secrets, or connections. */
  onDataChanged(listener: () => void): () => void
  /** Screen data for one desktop view; null means it closed. */
  onDesktopData(viewId: string, listener: (data: Uint8Array | null) => void): () => void
}
