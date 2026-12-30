import { z } from 'zod'
import type { BotConfig } from './bot.ts'

/** `risky` applies changes that give a bot no new access. `all` waits for the user every time. */
export const ReviewChoice = z.enum(['risky', 'all'])
export type ReviewChoice = z.infer<typeof ReviewChoice>

export const WorkspaceInput = z.strictObject({
  id: z.string().optional(),
  name: z.string().trim().min(1, 'Name is required').max(60),
  /** Where the bots are kept as YAML files, usually inside a git repository. */
  folder: z.string().max(4000).nullable(),
  review: ReviewChoice,
  schedulesPaused: z.boolean(),
})

/** A project: bots that can hand work to each other, with secrets and connections of their own. */
export type Workspace = { id: string; name: string; folder: string | null; review: ReviewChoice; schedulesPaused: boolean }

type Scoped = { name: string; workspaceId: string | null }

/** What the bots of a workspace can use: its own things and the shared ones. Its own win if both have a name. */
export function visibleIn<T extends Scoped>(items: T[], workspaceId: string): T[] {
  const own = items.filter((item) => item.workspaceId === workspaceId)
  return items.filter((item) => item.workspaceId === workspaceId || (item.workspaceId === null && !own.some(({ name }) => name === item.name)))
}

export const FileName = z.string().max(255).regex(/^[^/\\\0.][^/\\\0]*\.ya?ml$/i, 'That is not the name of a bot file')

/** How a bot and its file compare. */
export type FileState =
  | 'synced'
  /** The file changed, and the change waits for the user. */
  | 'review'
  /** Changed both in Mithril and in the file. */
  | 'conflict'
  /** A file without a bot. */
  | 'new'
  /** A bot whose file is gone. */
  | 'missing'
  /** The file cannot be read as a bot. */
  | 'error'

export type FolderFile = {
  path: string
  botId: string | null
  name: string
  state: FileState
  /** Identifies the content this describes, so that a decision cannot apply to something newer. */
  hash: string | null
  /** Why a change waits. */
  reasons: string[]
  /** What stops the file from being used. */
  problem: string | null
  /** What the file asks for. */
  config: BotConfig | null
  /** The bot as it is and as the file wants it, written the same way so that they can be compared. */
  before: string | null
  after: string | null
}

export type FolderStatus = { workspaceId: string; folder: string; problem: string | null; files: FolderFile[] }

export const needsUser = ({ state }: FolderFile) => state !== 'synced'

/** An earlier state of a bot, from the log. */
export type BotVersion = { seq: number; savedAt: string; from: 'folder' | 'restore' | 'idea' | null; config: BotConfig; tests?: { passed: number; total: number } }
