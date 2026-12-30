import { useEffect, useMemo, useState } from 'react'
import type { Bot, BotConfig } from '../shared/bot.ts'
import type { AuditEvent } from '../shared/events.ts'
import type { IdeaList } from '../shared/ideas.ts'
import { call, onDataChanged, onRunUpdate } from './api.ts'
import { useAction } from './ui.tsx'

/** The ideas of one bot, with its saved settings and the `seen` that stands for them. They belong together, so they only change together. */
export type LoadedIdeas = { ideas: IdeaList['ideas']; config: BotConfig; seen: number }

export const isAboutIdea = ({ type }: AuditEvent) => type.startsWith('idea.')
export const countVotes = (votes: number) => `${votes} ${votes === 1 ? 'vote' : 'votes'}`

/** Null if the bot is gone. */
export async function loadIdeas(ask: typeof call, botId: string): Promise<LoadedIdeas | null> {
  const { bots, ideas } = await ask('ideas:list', { botId })
  // Asked for after `seen`. If the bot is saved in between, `seen` is too old and accepting is refused. The other way round,
  // `seen` could stand for settings that the user was never shown.
  const config = (await ask('bots:list')).find(({ id }) => id === botId)?.config
  const seen = bots[0]?.seen
  return config && seen !== undefined ? { ideas, config, seen } : null
}

/** Answers can overtake each other. One that was asked for before the shown one is left out. */
export function newestOnly<T>(load: () => Promise<T | null>, show: (answer: T) => void): () => Promise<void> {
  let asked = 0
  let shown = 0
  return async () => {
    const turn = ++asked
    const answer = await load()
    if (answer === null || turn < shown) return
    shown = turn
    show(answer)
  }
}

/** Keeps up with new ideas and votes, and with what changes the bot. Decisions made in the window need `reload`. */
export function useIdeas(bot: Bot | null) {
  const id = bot?.id
  const [loaded, setLoaded] = useState<LoadedIdeas | null>(null)
  const { error, run: act } = useAction()
  const reload = useMemo(() => newestOnly(async () => (id === undefined ? null : loadIdeas(call, id)), setLoaded), [id])
  useEffect(() => void act(reload), [id, bot?.updatedAt])
  useEffect(() => {
    if (id === undefined) return
    let soon: ReturnType<typeof setTimeout> | undefined
    // Several of these come at once.
    const refresh = () => {
      clearTimeout(soon)
      soon = setTimeout(() => void reload().catch(() => {}), 100)
    }
    const unsubscribe = onRunUpdate((update) => {
      if (update.type === 'record' && isAboutIdea(update.record.event)) refresh()
    })
    const forget = onDataChanged(refresh)
    return () => {
      unsubscribe()
      forget()
      clearTimeout(soon)
    }
  }, [id])
  return { loaded, error, reload }
}
