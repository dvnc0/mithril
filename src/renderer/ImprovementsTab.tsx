import { useContext, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import type { BotConfig } from '../shared/bot.ts'
import { describeChange, SOURCE_NAMES } from '../shared/describe.ts'
import { toYaml } from '../shared/document.ts'
import { errorMessage } from '../shared/errors.ts'
import { applyChange, editedChange, isOpen, type IdeaChange } from '../shared/ideas.ts'
import type { Provider } from '../shared/provider.ts'
import { canonical, reviewReasons } from '../shared/review.ts'
import { call } from './api.ts'
import { Diff, ErrorNote, Field, OpenRun, useAction } from './ui.tsx'
import { countVotes, type LoadedIdeas } from './useIdeas.ts'

/** What the user wrote about an idea and did not send yet. `text` is there once it differs from the bot's. */
type IdeaDraft = { text?: string | undefined; reason?: string }
/** By the id of the idea. */
export type IdeaDrafts = Record<string, IdeaDraft | undefined>
type ListedIdea = LoadedIdeas['ideas'][number]

type Props = {
  loaded: LoadedIdeas | null
  loadError: string | null
  providers: Provider[]
  /** The bot has unsaved edits. */
  dirty: boolean
  /** The idea to scroll to. */
  wanted: string | null
  onShown: () => void
  drafts: IdeaDrafts
  onDrafts: Dispatch<SetStateAction<IdeaDrafts>>
  onReload: () => Promise<void>
  onOpenSettings: () => void
}

const cardId = (ideaId: string) => `idea-${ideaId}`

/** What the bot suggested for its own setup, for the user to decide. */
export function ImprovementsTab({ loaded, loadError, providers, dirty, wanted, onShown, drafts, onDrafts, onReload, onOpenSettings }: Props) {
  const { busy, error, run: act } = useAction()
  const [decidedId, setDecidedId] = useState<string | null>(null)
  const [outcome, setOutcome] = useState<string | null>(null)
  const outcomeNote = useRef<HTMLParagraphElement>(null)
  const usedButton = useRef<Element>(null)
  /** Another object after each decision, once the ideas are up to date. */
  const [settled, setSettled] = useState<{ ideaId: string; worked: boolean } | null>(null)
  useEffect(() => {
    if (wanted === null || !loaded) return
    // Also if it is gone, so that it does not take the focus later.
    onShown()
    const card = document.getElementById(cardId(wanted))
    if (!card) return
    // It may have been decided meanwhile, and those are folded away.
    const folded = card.closest('details')
    if (folded) folded.open = true
    card.scrollIntoView({ block: 'start' })
    card.focus({ preventScroll: true })
  }, [wanted, loaded])
  // The button that was used is gone or was off for a moment, which leaves the keyboard nowhere.
  useEffect(() => {
    if (!settled) return
    const card = document.getElementById(cardId(settled.ideaId))
    const focused = document.activeElement
    // The user may have gone on elsewhere, or be typing in the card.
    if (focused && focused !== document.body && focused !== usedButton.current) return
    if (!settled.worked) card?.focus({ preventScroll: true })
    // A card that is folded away takes no focus.
    if (settled.worked || document.activeElement !== card) outcomeNote.current?.focus({ preventScroll: true })
  }, [settled])
  if (!loaded) return <ErrorNote message={loadError} />
  const { ideas, config, seen } = loaded
  const proposed = ideas.filter(({ status }) => status === 'proposed')
  const collecting = ideas.filter(({ status }) => status === 'collecting')
  const decided = ideas.filter((idea) => !isOpen(idea)).toSorted((a, b) => ((a.decidedAt ?? '') < (b.decidedAt ?? '') ? 1 : -1))
  /** Tells the buttons of one idea from those of the others. */
  const nameOf = ({ id, title }: ListedIdea) => (ideas.some((other) => other.id !== id && other.title === title) ? `${title} (${id})` : title)
  const decide = (ideaId: string, work: () => Promise<string>) => {
    // Enter in the field for the reason also denies, and then the focus is there.
    usedButton.current = document.activeElement instanceof HTMLButtonElement ? document.activeElement : null
    setDecidedId(ideaId)
    setOutcome(null)
    void act(async () => {
      let worked = false
      try {
        setOutcome(await work())
        worked = true
      } finally {
        // Also when it was refused, since then something else changed. What the decision came to matters more than a failure here.
        await onReload().catch(() => {})
        if (worked) onDrafts((current) => ({ ...current, [ideaId]: undefined }))
        setSettled({ ideaId, worked })
      }
    })
  }
  const cards = (list: ListedIdea[]) =>
    list.map((idea) => (
      <IdeaCard
        key={idea.id} idea={idea} name={nameOf(idea)} config={config} providers={providers} dirty={dirty} busy={busy} error={idea.id === decidedId ? error : null} onOpenSettings={onOpenSettings}
        draft={drafts[idea.id] ?? {}} onDraft={(edit) => onDrafts((current) => ({ ...current, [idea.id]: { ...current[idea.id], ...edit } }))}
        onAccept={() =>
          decide(idea.id, async () => {
            const text = drafts[idea.id]?.text
            const { version } = await call('ideas:accept', { id: idea.id, seen, ...(text !== undefined && { text }) })
            if (idea.change.kind === 'note') return `Marked “${idea.title}” as done.`
            return version === null ? `Accepted “${idea.title}”. The bot already had this, so nothing changed.` : `Accepted “${idea.title}”. Settings and History show the change.`
          })
        }
        onDeny={() =>
          decide(idea.id, async () => {
            const reason = drafts[idea.id]?.reason ?? ''
            await call('ideas:deny', { id: idea.id, ...(reason.trim() !== '' && { reason }) })
            return `Denied “${idea.title}”.`
          })
        }
      />
    ))
  return (
    <div className="ideas">
      <p ref={outcomeNote} className="hint" role="status" tabIndex={-1}>{outcome}</p>
      {![...proposed, ...collecting].some(({ id }) => id === decidedId) && <ErrorNote message={error} />}
      {ideas.length === 0 && (
        <p className="empty">
          {config.ideaVotes === null ? 'This bot may not suggest improvements. You can allow this under “Ideas from the bot” in Settings.' : 'No ideas yet. When its setup holds the bot back, it can suggest a change.'}
        </p>
      )}
      {proposed.length > 0 && (
        <section aria-label="To decide">
          <h2>To decide</h2>
          {cards(proposed)}
        </section>
      )}
      {collecting.length > 0 && (
        <section aria-label="Still collecting votes">
          <h2>Still collecting votes</h2>
          <p className="hint">Later runs vote for these. You need not wait for them.</p>
          {cards(collecting)}
        </section>
      )}
      {decided.length > 0 && (
        <details>
          <summary>Decided ({decided.length})</summary>
          <ul className="list" aria-label="Decided">
            {decided.map((idea) => (
              <DecidedIdea
                key={idea.id} idea={idea} name={nameOf(idea)} busy={busy}
                onReopen={() =>
                  decide(idea.id, async () => {
                    await call('ideas:reopen', { id: idea.id })
                    return `Reopened “${idea.title}”. It starts collecting votes again from zero.`
                  })
                }
              />
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}

/** What accepting would do. `after` is only there if it changes the settings, and `problem` if it cannot be accepted. */
type Preview = { change: IdeaChange; after: BotConfig | null; note: string | null; problem: string | null }

function previewOf(config: BotConfig, idea: IdeaChange, text: string | undefined): Preview {
  const none = { change: idea, after: null, note: null, problem: null }
  try {
    const change = editedChange(idea, text)
    if (change.kind === 'note') return none
    const applied = applyChange(config, change)
    if (applied.problem !== null) {
      return applied.isDone ? { ...none, change, note: `${applied.problem}, so accepting this saves nothing.` } : { ...none, change, problem: `This change does not fit the bot’s settings now. ${applied.problem}${/[.!?]$/.test(applied.problem) ? '' : '.'} You can deny it, and the bot reads your reason.` }
    }
    if (canonical(applied.config) === canonical(config)) return { ...none, change, note: 'The bot already has this, so accepting it saves nothing.' }
    return { ...none, change, after: applied.config }
  } catch (error) {
    return { ...none, problem: errorMessage(error) }
  }
}

type CardProps = {
  idea: ListedIdea
  name: string
  config: BotConfig
  providers: Provider[]
  dirty: boolean
  busy: boolean
  error: string | null
  draft: IdeaDraft
  onDraft: (edit: IdeaDraft) => void
  onAccept: () => void
  onDeny: () => void
  onOpenSettings: () => void
}

function IdeaCard({ idea, name, config, providers, dirty, busy, error, draft: { text, reason = '' }, onDraft, onAccept, onDeny, onOpenSettings }: CardProps) {
  const suggested = idea.change
  const openRun = useContext(OpenRun)
  const [startsEdited] = useState(text !== undefined)
  const { change, after, note, problem } = useMemo(() => previewOf(config, idea.change, text), [config, idea, text])
  const diff = useMemo(() => after && { before: toYaml(config, providers), after: toYaml(after, providers), reasons: reviewReasons(config, after) }, [config, after, providers])
  const id = cardId(idea.id)
  const isNote = change.kind === 'note'
  // A note changes no settings, so it cannot get in the way of unsaved ones.
  const blocked = problem ?? (dirty && !isNote ? 'Save or discard your changes in the bot’s settings first.' : null)
  const votes = idea.status === 'collecting' && config.ideaVotes !== null ? `${idea.votes} of ${countVotes(config.ideaVotes)}` : countVotes(idea.votes)
  return (
    <section id={id} className="card proposal" aria-labelledby={`${id}-title`} tabIndex={-1}>
      <h3 id={`${id}-title`}>{idea.title}</h3>
      <div>
        <p className="hint">Why, in the bot’s words</p>
        <blockquote className="prose">{idea.why}</blockquote>
      </div>
      <div>
        <p className="hint">{isNote ? 'Only you can do this' : change === suggested ? 'The change, word for word' : 'The change with your text, word for word'}</p>
        <pre className="change">{describeChange(change)}</pre>
      </div>
      {suggested.kind === 'instructions' && (
        <details open={startsEdited}>
          <summary aria-label={`Edit the text of ${name}`}>Edit the text</summary>
          <Field label="Text to use" hint={suggested.replace === '' ? undefined : 'It takes the place of the same passage as before. Blank: the passage is only removed'}>
            <textarea aria-label={`Text to use for ${name}`} rows={6} value={text ?? suggested.text} onChange={({ target: { value } }) => onDraft({ text: value === suggested.text ? undefined : value })} />
          </Field>
          {text !== undefined && (
            <button type="button" className="quiet" aria-label={`Use the bot’s text for ${name}`} onClick={() => onDraft({ text: undefined })}>
              Use the bot’s text
            </button>
          )}
        </details>
      )}
      {diff && (
        <>
          {diff.reasons.length > 0 && (
            <div>
              <p className="warn">Accepting gives the bot more than it has now:</p>
              <ul className="problems">
                {diff.reasons.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          )}
          <Diff before={diff.before} after={diff.after} />
        </>
      )}
      <details open={idea.status === 'proposed'}>
        <summary aria-label={`${votes} for ${name}`}>{votes}</summary>
        <ul className="votes">
          {idea.votesFrom.map(({ runId, reason: how, createdAt }) => {
            const when = new Date(createdAt).toLocaleString()
            return (
              <li key={runId}>
                <time className="hint" dateTime={createdAt}>{when}</time>{' '}
                <button type="button" className="link" aria-label={`Open its run of ${when}, for ${name}`} onClick={() => openRun(runId)}>
                  Open its run
                </button>
                <blockquote className="prose">{how}</blockquote>
              </li>
            )
          })}
        </ul>
      </details>
      {note && <p className="hint">{note}</p>}
      {blocked && <p id={`${id}-blocked`} className="warn">{blocked}</p>}
      <ErrorNote message={error} />
      <form
        className="actions"
        onSubmit={(event) => {
          event.preventDefault()
          onDeny()
        }}
      >
        <button
          type="button" className="primary" disabled={busy || blocked !== null} aria-label={`${isNote ? 'Mark as done' : 'Accept'}: ${name}`} aria-describedby={blocked ? `${id}-blocked` : undefined}
          onClick={onAccept}
        >
          {isNote ? 'Mark as done' : 'Accept'}
        </button>
        {isNote && (
          <button type="button" aria-label={`Open Settings for ${name}`} onClick={onOpenSettings}>
            Open Settings
          </button>
        )}
        <span className="spacer" />
        <input aria-label={`Why you deny ${name} (optional)`} placeholder="Why not? The bot reads this (optional)" maxLength={500} value={reason} onChange={(event) => onDraft({ reason: event.target.value })} />
        <button disabled={busy} aria-label={`Deny: ${name}`}>
          Deny
        </button>
      </form>
    </section>
  )
}

function DecidedIdea({ idea, name, busy, onReopen }: { idea: ListedIdea; name: string; busy: boolean; onReopen: () => void }) {
  const { status, change, denyReason, decidedAt, decidedBy } = idea
  const isDenied = status === 'denied'
  return (
    <li id={cardId(idea.id)} className="reference" tabIndex={-1}>
      <details>
        <summary>
          <strong>{idea.title}</strong>{' '}
          <span className="hint">
            {isDenied ? 'Denied' : change.kind === 'note' ? 'Done' : 'Accepted'}
            {decidedBy && ` by ${SOURCE_NAMES[decidedBy]}`}
            {decidedAt && `, ${new Date(decidedAt).toLocaleString()}`}
          </span>
        </summary>
        {denyReason && <p>Your reason: {denyReason}</p>}
        <p className="hint">What the bot suggested</p>
        <pre>{describeChange(change)}</pre>
      </details>
      {isDenied && (
        <button type="button" disabled={busy} title="It starts collecting votes again from zero" aria-label={`Reopen: ${name}`} onClick={onReopen}>
          Reopen
        </button>
      )}
    </li>
  )
}
