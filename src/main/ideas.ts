import type { BotConfig } from '../shared/bot.ts'
import { describeIssues } from '../shared/document.ts'
import { applyChange, IdeaChange } from '../shared/ideas.ts'
import { canonical } from '../shared/review.ts'
import type { Handlers } from './dispatch.ts'
import type { Store } from './store.ts'

type Deps = {
  store: Store
  /** Throws if the bot cannot work with these settings. */
  check: (id: string, workspaceId: string, config: BotConfig) => Promise<void>
  /** An accepted idea saved a version, which linked folders and the window should show. */
  changed: () => Promise<void>
}

const STALE = 'The bot’s settings changed since you looked at this idea. Look at it again, then decide'

/**
 * How the user decides about the ideas of bots, from the window, the command line or an assistant. Bots have no way to these:
 * their `improve` tool only suggests and votes.
 */
export function ideaHandlers({ store, check, changed }: Deps): Pick<Handlers, 'ideas:list' | 'ideas:accept' | 'ideas:deny' | 'ideas:reopen'> {
  return {
    'ideas:list': ({ botId }) => {
      const bots = botId === undefined ? store.listBots() : [store.getBot(botId)].filter((bot) => bot !== null)
      if (bots.length === 0 && botId !== undefined) throw new Error('That bot no longer exists')
      return {
        bots: bots.map(({ id }) => ({ botId: id, seen: store.settingsSeq(id) })),
        ideas: bots.flatMap(({ id }) => store.listIdeas(id)).map((idea) => ({ ...idea, votesFrom: store.ideaVotes(idea.id) })),
      }
    },
    'ideas:accept': async ({ id, seen, text }, by) => {
      const idea = store.ideaToDecide(id, 'proposed')
      const change = edited(idea.change, text)
      // A note only asks the user to do something, so it is done once they say so, whatever the settings are.
      if (change.kind === 'note') return { idea: store.acceptIdea(id, change, null, by), version: null }
      const bot = store.getBot(idea.botId)
      if (!bot) throw new Error('That bot no longer exists')
      if (store.settingsSeq(bot.id) !== seen) throw new Error(STALE)
      // Made to the settings the bot has now, so that what else changed since the idea came up stays.
      const applied = applyChange(bot.config, change)
      if (applied.problem !== null && !applied.isDone) throw new Error(applied.problem)
      const { config } = applied
      if (config === null || canonical(config) === canonical(bot.config)) return { idea: store.acceptIdea(id, change, null, by), version: null }
      await check(bot.id, bot.workspaceId, config)
      const accepted = store.transaction(() => {
        // Checking takes a moment, in which another click may have decided it or the bot may have changed.
        store.ideaToDecide(id, 'proposed')
        if (store.settingsSeq(bot.id) !== seen) throw new Error(STALE)
        store.saveBot(bot.id, config, { from: 'idea', ideaId: id })
        const version = store.settingsSeq(bot.id)
        return { idea: store.acceptIdea(id, change, version, by), version }
      })
      await changed()
      return accepted
    },
    'ideas:deny': ({ id, reason }, by) => store.denyIdea(id, reason || null, by),
    'ideas:reopen': ({ id }, by) => store.reopenIdea(id, by),
  }
}

/** The change with the user's own text in the place of the bot's. */
function edited(change: IdeaChange, text: string | undefined): IdeaChange {
  if (text === undefined) return change
  if (change.kind !== 'instructions') throw new Error('Only instructions can be edited before accepting. Accept or deny this idea as it is')
  const checked = IdeaChange.safeParse({ ...change, text })
  if (!checked.success) throw new Error(describeIssues(checked.error))
  return checked.data
}
