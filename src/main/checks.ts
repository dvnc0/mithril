import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { botProblems, handoffGroup, modelProblems, modelsOf, type Bot, type BotConfig } from '../shared/bot.ts'
import { secretsIn } from '../shared/notice.ts'
import { visibleIn } from '../shared/workspace.ts'
import { noticesOf } from './notices.ts'
import type { Store } from './store.ts'
import { pathOf } from './watch.ts'

/** Throws a message for the user if a bot cannot work in a workspace. Every way of saving a bot goes through this. */
export async function checkBot(store: Store, learnModels: (config: BotConfig) => Promise<unknown>, id: string | undefined, workspaceId: string, config: BotConfig): Promise<void> {
  if (!store.getWorkspace(workspaceId)) throw new Error('That workspace no longer exists')
  if (modelsOf(config).some(({ providerId }) => !store.getProvider(providerId))) throw new Error('Choose a provider for every model')
  await learnModels(config)
  const servers = visibleIn(store.listMcpServers(), workspaceId)
  const unknown = config.connections.find(({ server }) => !servers.some(({ name }) => name === server))
  if (unknown) throw new Error(`There is no connection called ${unknown.server}`)
  const [modelProblem] = modelProblems(config, (model) => store.modelInfo(model))
  if (modelProblem) throw new Error(modelProblem)
  const missing = config.secrets.find((name) => !store.findSecret(workspaceId, name))
  if (missing) throw new Error(`There is no secret named ${missing}`)
  if (config.saveTo !== null && config.trigger?.type === 'folder' && resolve(pathOf(config.saveTo)) === resolve(pathOf(config.trigger.folder))) {
    throw new Error('Files this bot saves would start it again. Choose another folder for them than the one its trigger watches')
  }
  const [problem] = botProblems(id, config, store.botsIn(workspaceId))
  if (problem) throw new Error(problem)
}

type Kind = 'secrets' | 'connections'
const listOf = (store: Store, kind: Kind): { id: string; name: string; workspaceId: string | null }[] => (kind === 'secrets' ? store.listSecrets() : store.listMcpServers())
const namesUsed = (config: BotConfig, kind: Kind) => (kind === 'secrets' ? config.secrets : config.connections.map(({ server }) => server))

/** The same for a workspace's notifications. */
function namesNotified(store: Store, workspaceId: string, kind: Kind): string[] {
  const settings = noticesOf(store, workspaceId)
  const places = [settings?.via, settings?.answers].filter((place) => place != null)
  return places.flatMap((place) => (kind === 'secrets' ? secretsIn(place) : place.type === 'tool' ? [place.connection] : []))
}

/** Throws if something still needs this secret or connection. */
export function checkUnused(store: Store, kind: Kind, id: string): void {
  const what = kind === 'secrets' ? 'secret' : 'connection'
  const bot = userOf(store, kind, id)
  if (bot) throw new Error(`"${bot.config.name}" still uses this ${what}`)
  const items = listOf(store, kind)
  const workspace = store.listWorkspaces().find((other) => visibleIn(items, other.id).some((item) => item.id === id && namesNotified(store, other.id, kind).includes(item.name)))
  if (workspace) throw new Error(`The notifications of ${workspace.name} still use this ${what}`)
}

/** A bot that uses this very secret or connection, not another with the same name. */
export function userOf(store: Store, kind: Kind, id: string): Bot | undefined {
  const items = listOf(store, kind)
  return store.listBots().find((bot) => visibleIn(items, bot.workspaceId).some((item) => item.id === id && namesUsed(bot.config, kind).includes(item.name)))
}

/** Decides where a secret or connection lives, and throws if that would clash or take it from a bot. */
export function placeFor(store: Store, kind: Kind, id: string | undefined, name: string, wanted: string | null | undefined): string | null {
  const items = listOf(store, kind)
  const existing = items.find((item) => item.id === id)
  const workspaceId = wanted === undefined ? (existing?.workspaceId ?? null) : wanted
  if (workspaceId !== null && !store.getWorkspace(workspaceId)) throw new Error('That workspace no longer exists')
  if (items.some((item) => item.id !== id && item.name === name && item.workspaceId === workspaceId)) throw new Error(`${name} already exists`)
  if (existing && existing.workspaceId !== workspaceId) {
    const after = items.map((item) => (item.id === id ? { ...item, workspaceId } : item))
    const loser = store.listBots().find((bot) => namesUsed(bot.config, kind).includes(name) && !visibleIn(after, bot.workspaceId).some((item) => item.name === name))
    if (loser) throw new Error(`"${loser.config.name}" in another workspace still uses ${name}`)
    const silenced = store.listWorkspaces().find((other) => namesNotified(store, other.id, kind).includes(name) && !visibleIn(after, other.id).some((item) => item.name === name))
    if (silenced) throw new Error(`The notifications of ${silenced.name} still use ${name}`)
  }
  return workspaceId
}

/** The bots to move together. Throws if one of them could not work in the other workspace. */
export function botsToMove(store: Store, id: string, workspaceId: string): Bot[] {
  const bot = store.getBot(id)
  if (!bot) throw new Error('That bot no longer exists')
  const target = store.getWorkspace(workspaceId)
  if (!target) throw new Error('That workspace no longer exists')
  if (bot.workspaceId === workspaceId) return []
  const group = handoffGroup(bot, store.listBots())
  const taken = store.botsIn(workspaceId).map(({ config }) => config.name)
  for (const { config } of group) {
    if (taken.includes(config.name)) throw new Error(`${target.name} already has a bot called ${config.name}`)
    for (const kind of ['secrets', 'connections'] as const) {
      const there = visibleIn(listOf(store, kind), workspaceId).map(({ name }) => name)
      const missing = namesUsed(config, kind).find((name) => !there.includes(name))
      if (missing) throw new Error(`${config.name} uses ${missing}, which ${target.name} does not have`)
    }
  }
  return group
}

/** The real path of a folder the user wants to link, so that one folder cannot be linked twice under two names. */
export function checkFolder(store: Store, id: string | undefined, folder: string | null): string | null {
  if (folder === null || (id !== undefined && store.getWorkspace(id)?.folder === folder)) return folder
  if (!isAbsolute(folder)) throw new Error('Give the full path of the folder')
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`There is no folder ${folder}`)
  const path = realpathSync(folder)
  const other = store.listWorkspaces().find((workspace) => workspace.id !== id && workspace.folder === path)
  if (other) throw new Error(`${other.name} already uses that folder`)
  return path
}
