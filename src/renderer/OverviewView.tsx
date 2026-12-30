import { useContext, useEffect, useState, type ReactNode } from 'react'
import type { Bot } from '../shared/bot.ts'
import { describeSubject } from '../shared/describe.ts'
import type { Run } from '../shared/events.ts'
import type { Overview, Upcoming } from '../shared/overview.ts'
import { describeSchedule } from '../shared/schedule.ts'
import { describeTrigger } from '../shared/trigger.ts'
import type { Workspace } from '../shared/workspace.ts'
import { call, onDataChanged, onRunUpdate } from './api.ts'
import { ErrorNote, OpenRun, StatusBadge, useAction } from './ui.tsx'
import { countVotes, isAboutIdea } from './useIdeas.ts'

type Props = { bots: Bot[]; workspaces: Workspace[]; /** With an idea, at that idea. */ onOpenBot: (bot: Bot, ideaId?: string) => void }

const REFRESH_MS = 10_000

/** What all bots are doing, in every workspace. */
export function OverviewView({ bots, workspaces, onOpenBot }: Props) {
  const [overview, setOverview] = useState<Overview | null>(null)
  const { error, run: act } = useAction()
  const openRun = useContext(OpenRun)
  useEffect(() => {
    const load = async () => setOverview(await call('overview:get'))
    const refresh = () => void load().catch(() => {})
    let soon: ReturnType<typeof setTimeout> | undefined
    void act(load)
    const unsubscribe = onRunUpdate((update) => {
      if (update.type !== 'run' && update.type !== 'approval' && !(update.type === 'record' && isAboutIdea(update.record.event))) return
      // Several of these come at once.
      clearTimeout(soon)
      soon = setTimeout(refresh, 100)
    })
    const forget = onDataChanged(refresh)
    // Schedules and triggers move on without telling the window.
    const timer = setInterval(refresh, REFRESH_MS)
    return () => {
      unsubscribe()
      forget()
      clearInterval(timer)
      clearTimeout(soon)
    }
  }, [])
  if (!overview) return <ErrorNote message={error} />
  const { needs, ideas, active, upcoming, problems, running, maxRunning } = overview
  const placeOf = (botId: string) => {
    const bot = bots.find(({ id }) => id === botId)
    return workspaces.length > 1 ? workspaces.find(({ id }) => id === bot?.workspaceId)?.name : undefined
  }
  const waiting = new Set(needs.map(({ run }) => run.id))
  const runRow = (run: Run, text: string) => (
    <Row key={run.id} name={run.botName} place={placeOf(run.botId)} badge={<StatusBadge status={run.status} needsUser={waiting.has(run.id)} />} text={text} time={run.startedAt} onOpen={() => openRun(run.id)} />
  )
  return (
    <>
      <header className="page-head">
        <h1>Overview</h1>
      </header>
      <ErrorNote message={error} />
      <Section title="Needs you" empty="Nothing needs you.">
        {needs.map(({ approval, run }) => (
          <Row
            key={approval.id} name={run.botName} place={placeOf(run.botId)} badge={<span className="badge badge-waiting">{approval.subject.kind === 'question' ? 'Question' : 'Asks for'}</span>}
            text={describeSubject(approval.subject)} time={approval.createdAt} onOpen={() => openRun(run.id)}
          />
        ))}
      </Section>
      <Section title="Suggested improvements" empty="No idea of a bot has enough votes yet.">
        {ideas.flatMap(({ id, botId, title, votes }) => {
          const bot = bots.find((other) => other.id === botId)
          return bot ? [<Row key={id} name={bot.config.name} place={placeOf(botId)} badge={<span className="badge badge-waiting">{countVotes(votes)}</span>} text={title} time={null} onOpen={() => onOpenBot(bot, id)} />] : []
        })}
      </Section>
      <Section title="Now" empty="No bots are running." note={maxRunning !== null && running >= maxRunning ? `${running} running. Bots that start by themselves wait for room.` : undefined}>
        {active.map((run) => runRow(run, run.task))}
      </Section>
      <Section title="Starts by itself" empty="No bot has a schedule or trigger.">
        {upcoming.flatMap((item) => {
          const bot = bots.find(({ id }) => id === item.botId)
          return bot ? [<Row key={bot.id} name={bot.config.name} place={placeOf(bot.id)} text={describeUpcoming(bot, item)} time={item.queued ? null : item.next} onOpen={() => onOpenBot(bot)} />] : []
        })}
      </Section>
      <Section title="Went wrong in the last week" empty="Nothing went wrong.">
        {problems.map((run) => runRow(run, run.reason ?? run.task))}
      </Section>
    </>
  )
}

function describeUpcoming({ config: { schedule, trigger } }: Bot, { paused, queued, news }: Upcoming): string {
  return [
    paused === 'bot' ? 'Paused' : paused === 'workspace' ? 'Paused with its workspace' : queued ? 'Due, waiting for room' : '',
    schedule ? describeSchedule(schedule) : '',
    trigger ? `when ${describeTrigger(trigger)}` : '',
    news > 0 ? `${news} new ${news === 1 ? 'thing waits' : 'things wait'}` : '',
  ].filter(Boolean).join(' · ')
}

function Section({ title, empty, note, children }: { title: string; empty: string; note?: string | undefined; children: ReactNode[] }) {
  return (
    <section className="overview" aria-label={title}>
      <h2>{title}</h2>
      {note && <p className="hint">{note}</p>}
      {children.length > 0 ? <ul className="list">{children}</ul> : <p className="hint">{empty}</p>}
    </section>
  )
}

type RowProps = { name: string; place: string | undefined; badge?: ReactNode; text: string; time: string | null; onOpen: () => void }

function Row({ name, place, badge, text, time, onOpen }: RowProps) {
  return (
    <li>
      <button onClick={onOpen}>
        {badge}
        <strong>{name}</strong>
        {place && <span className="hint">{place}</span>}
        <span className="clip">{text}</span>
        {time && <time className="hint" dateTime={time}>{new Date(time).toLocaleString()}</time>}
      </button>
    </li>
  )
}
