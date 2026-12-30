import { useEffect, useRef, useState } from 'react'
import type { Bot, BotConfig } from '../shared/bot.ts'
import type { AuditEvent } from '../shared/events.ts'
import type { IdeaList } from '../shared/ideas.ts'
import { call, onDataChanged, onRunUpdate } from './api.ts'
import { useAction } from './ui.tsx'

/** The ideas of one bot, with its saved settings and the `seen` that stands for them. They belong together, so they only change together. */
export type LoadedIdeas = { ideas: IdeaList['ideas']; config: BotConfig; seen: number }

export const isAboutIdea = ({ type }: AuditEvent) => type.startsWith('idea.')
export const countVotes = (votes: number) => `${votes} ${votes === 1 ? 'vote' : 'votes'}`

/** Keeps up with new ideas and votes, and with what changes the bot. Decisions made in the window need `reload`. */
export function useIdeas(bot: Bot | null) {
  const id = bot?.id
  const [loaded, setLoaded] = useState<LoadedIdeas | null>(null)
  const { error, run: act } = useAction()
  const turns = useRef({ asked: 0, shown: 0 })
  const reload = async () => {
    if (id === undefined) return
    const turn = ++turns.current.asked
    const { bots, ideas } = await call('ideas:list', { botId: id })
    // Asked for after `seen`. If the bot is saved in between, `seen` is too old and accepting is refused. The other way round,
    // `seen` could stand for settings that the user was never shown.
    const config = (await call('bots:list')).find((other) => other.id === id)?.config
    const seen = bots[0]?.seen
    // Answers can overtake each other.
    if (!config || seen === undefined || turn < turns.current.shown) return
    turns.current.shown = turn
    setLoaded({ ideas, config, seen })
  }
  useEffect(() => void act(reload), [id, bot?.updatedAt])
  useEffect(() => {
    if (id === undefined) return
    const refresh = () => void reload().catch(() => {})
    let soon: ReturnType<typeof setTimeout> | undefined
    const unsubscribe = onRunUpdate((update) => {
      if (update.type !== 'record' || !isAboutIdea(update.record.event)) return
      // Several of these come at once.
      clearTimeout(soon)
      soon = setTimeout(refresh, 100)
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
