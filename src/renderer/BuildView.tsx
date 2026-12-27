import { useEffect, useRef, useState } from 'react'
import type { Bot } from '../shared/bot.ts'
import { draftsIn, plansIn, type Chat, type Draft, type Plan } from '../shared/chat.ts'
import { fromShortYaml, toYaml } from '../shared/document.ts'
import { restoreFiles } from '../shared/reference.ts'
import { errorMessage } from '../shared/errors.ts'
import type { AuditEvent, AuditRecord } from '../shared/events.ts'
import { formatCost, type ModelRef } from '../shared/model.ts'
import type { Provider } from '../shared/provider.ts'
import { reviewReasons } from '../shared/review.ts'
import type { Workspace } from '../shared/workspace.ts'
import { call, onRunUpdate } from './api.ts'
import type { ImportedBot } from './BotView.tsx'
import { Markdown } from './Markdown.tsx'
import { ModelChoice } from './ModelFields.tsx'
import { Diff, ErrorNote, useAction } from './ui.tsx'
import { useLog } from './useLog.ts'
import { BotAccess } from './YamlEditor.tsx'

type Props = {
  workspace: Workspace
  /** Those of the workspace. */
  bots: Bot[]
  providers: Provider[]
  onSaved: () => Promise<void>
  onOpenBot: (id: string) => void
  /** Opens a draft in the editor, without saving it. */
  onEdit: (draft: ImportedBot) => void
}

const EXAMPLES = [
  'Every weekday at 9, sum up the new issues of a GitHub repository for me',
  'When a PDF arrives in a folder, pull out the totals and add them to a spreadsheet',
  'Watch the price of a product and tell me when it drops',
]

/** A chat that plans bots with the user and drafts them. Only the user's buttons save anything. */
export function BuildView({ workspace, bots, providers, onSaved, onOpenBot, onEdit }: Props) {
  const [chats, setChats] = useState<Chat[] | null>(null)
  const [chosen, setChosen] = useState<string | null>(null)
  const { busy, error, run: act } = useAction()
  const put = (chat: Chat) => setChats((current) => [chat, ...(current ?? []).filter(({ id }) => id !== chat.id)])
  useEffect(() => {
    const unsubscribe = onRunUpdate((update) => {
      if (update.type === 'chat' && update.chat.workspaceId === workspace.id) put(update.chat)
    })
    void act(async () => {
      const stored = await call('chats:list', workspace.id)
      setChats(stored)
      setChosen(stored[0]?.id ?? null)
    })
    return unsubscribe
  }, [])
  const chat = chats?.find(({ id }) => id === chosen) ?? null
  const remove = (id: string) =>
    act(async () => {
      await call('chats:delete', id)
      setChats((current) => (current ?? []).filter((other) => other.id !== id))
      setChosen(null)
    })
  return (
    <>
      <header className="page-head">
        <h1>Build with chat</h1>
        {chats && chats.length > 0 && (
          <div className="actions">
            <select className="move chat-choice" aria-label="Chat" value={chosen ?? ''} onChange={(event) => setChosen(event.target.value || null)}>
              <option value="">New chat</option>
              {chats.map(({ id, title, busy: working }) => (
                <option key={id} value={id}>
                  {title}{working ? ' (working)' : ''}
                </option>
              ))}
            </select>
            {chat && (
              <>
                <button onClick={() => setChosen(null)}>New chat</button>
                <button className="danger quiet" disabled={busy || chat.busy} onClick={() => confirm('Delete this chat? The bots you saved from it stay.') && void remove(chat.id)}>
                  Delete chat
                </button>
              </>
            )}
          </div>
        )}
      </header>
      <ErrorNote message={error} />
      {chats && (
        <div className="build">
          {chat ? (
            <Conversation key={chat.id} {...{ chat, bots, providers, onSaved, onOpenBot, onEdit }} />
          ) : null}
          <Composer
            key={chat?.id ?? 'new'}
            chat={chat}
            workspaceId={workspace.id}
            providers={providers}
            model={chat?.model ?? chats[0]?.model ?? bots.at(-1)?.config.model ?? { providerId: providers[0]?.id ?? '', modelId: '' }}
            onSent={(sent) => {
              put(sent)
              setChosen(sent.id)
            }}
          />
        </div>
      )}
    </>
  )
}

function Composer({ chat, workspaceId, providers, model: known, onSent }: { chat: Chat | null; workspaceId: string; providers: Provider[]; model: ModelRef; onSent: (chat: Chat) => void }) {
  const [text, setText] = useState('')
  const [model, setModel] = useState(known)
  const { busy, error, run: act } = useAction()
  const working = chat?.busy ?? false
  return (
    <>
      {!chat && (
        <div className="stack">
          <p>Say what you want a bot to do. The assistant asks what it needs to know, makes a plan, and drafts the bot once you approve. Nothing is saved until you save it.</p>
          <div className="actions">
            {EXAMPLES.map((example) => (
              <button key={example} type="button" className="example" onClick={() => setText(example)}>
                {example}
              </button>
            ))}
          </div>
        </div>
      )}
      <form
        className="composer"
        aria-label="Message the assistant"
        onSubmit={(event) => {
          event.preventDefault()
          if (working || !text.trim()) return
          void act(async () => {
            const sent = await call('chats:say', { chatId: chat?.id ?? null, workspaceId, text, model })
            setText('')
            onSent(sent)
          })
        }}
      >
        <textarea
          aria-label="Message"
          rows={3}
          placeholder={chat ? 'Answer, or ask for a change' : 'What should the bot do?'}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) event.currentTarget.form?.requestSubmit()
          }}
        />
        <div className="composer-actions">
          <span className="spacer" />
          <span className="hint">Ctrl+Enter</span>
          {chat && working && (
            <button type="button" className="danger" onClick={() => void act(async () => void (await call('chats:stop', chat.id)))}>
              Stop
            </button>
          )}
          <button className="primary" disabled={busy || working || !text.trim() || !model.providerId || !model.modelId.trim()}>
            {working ? 'Working…' : 'Send'}
          </button>
        </div>
      </form>
      <ErrorNote message={error} />
      <details open={!known.modelId || undefined}>
        <summary className="hint">The assistant uses {model.modelId || 'no model yet'}</summary>
        <div className="chat-model">
          <ModelChoice value={model} providers={providers} onChange={setModel} />
          <p className="hint">A capable model plans and writes better bots. New bots use it too, unless you say otherwise.</p>
        </div>
      </details>
    </>
  )
}

type ConversationProps = Omit<Props, 'workspace'> & { chat: Chat }

function Conversation({ chat, bots, providers, onSaved, onOpenBot, onEdit }: ConversationProps) {
  const { error, run: act } = useAction()
  const { records, live } = useLog(chat.id, () => call('chats:events', chat.id), act)
  const end = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  useEffect(() => {
    if (pinned.current) end.current?.scrollIntoView({ block: 'end' })
  }, [records, live])
  const plans = new Map(plansIn(records).map((plan) => [plan.seq, plan]))
  const drafts = draftsIn(records)
  const calls = records.flatMap(({ event }) => (event.type === 'model.result' ? [event] : []))
  const cost = calls.reduce((sum, { costUsd }) => sum + (costUsd ?? 0), 0)
  const isPriced = calls.length > 0 && calls.every(({ costUsd, usage }) => costUsd !== null || usage === null)
  return (
    <>
      <ErrorNote message={error} />
      <div
        className="timeline"
        role="log"
        aria-label="Conversation"
        onScroll={({ currentTarget: el }) => {
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
        }}
      >
        {records.map((record) => {
          const plan = plans.get(record.seq)
          const draft = drafts.find(({ seq }) => seq === record.seq)
          if (plan) return <PlanCard key={record.seq} plan={plan} chat={chat} />
          if (draft) return <DraftCard key={record.seq} {...{ draft, chat, bots, providers, onSaved, onOpenBot, onEdit }} isReplaced={isReplaced(draft, drafts, providers)} />
          return <Entry key={record.seq} event={record.event} records={records} />
        })}
        {live.text && (
          <div className="entry">
            <Markdown text={live.text} />
          </div>
        )}
        {chat.busy && !live.text && <p className="entry note">Working…</p>}
        <div ref={end} />
      </div>
      {isPriced && <p className="hint">This chat has cost {formatCost(cost)} so far.</p>}
    </>
  )
}

const LOOKS: Record<string, string> = { read_bot: 'Read the bot', read_last_run: 'Looked at the last run of', list_models: 'Looked for models of' }

function Entry({ event, records }: { event: AuditEvent; records: AuditRecord[] }) {
  switch (event.type) {
    case 'user.message':
      return <div className="entry task">{event.text}</div>
    case 'model.result':
      if (event.purpose === 'summary') return <p className="entry note">Summed up the older part of this chat</p>
      return event.text ? <div className="entry"><Markdown text={event.text} /></div> : null
    case 'tool.result': {
      if (event.status !== 'error') return null
      const what = event.name === 'propose_bot' ? 'A draft had a problem, which the assistant was told' : 'Something did not work, which the assistant was told'
      return (
        <details className="entry note">
          <summary>{what}</summary>
          <p className="entry">{event.output}</p>
        </details>
      )
    }
    case 'tool.call': {
      const look = LOOKS[event.name]
      const input = event.input as Record<string, unknown> | null
      return look ? <p className="entry note">{look} {String(input?.['bot'] ?? input?.['provider'] ?? '')}</p> : null
    }
    case 'chat.approved':
      return <p className="entry note">You approved {plansIn(records).find(({ seq }) => seq === event.plan)?.title ?? 'the plan'}</p>
    case 'chat.saved':
      return <p className="entry note">You saved {event.botName}</p>
    case 'chat.finished':
      if (event.status === 'completed') return null
      return <p className={`entry ${event.status === 'stopped' ? 'note' : 'error'}`}>{event.status === 'stopped' ? 'You stopped the assistant' : (event.reason ?? 'The assistant stopped')}</p>
    default:
      return null
  }
}

function PlanCard({ plan, chat }: { plan: Plan; chat: Chat }) {
  const { busy, error, run: act } = useAction()
  return (
    <section className="entry card proposal" aria-label="Plan">
      <h2>{plan.title}</h2>
      <Markdown text={plan.plan} />
      <ErrorNote message={error} />
      {plan.approved ? (
        <p className="ok">You approved this plan</p>
      ) : plan.replaced ? (
        <p className="hint">There is a newer plan below</p>
      ) : (
        <div className="actions">
          <button className="primary" disabled={busy || chat.busy} onClick={() => void act(async () => void (await call('chats:approve', { chatId: chat.id, plan: plan.seq })))}>
            Approve and build
          </button>
          <span className="hint">Or write below what should be different</span>
        </div>
      )}
    </section>
  )
}

/** With `before`, also puts back the files that the draft leaves unchanged. */
function parseDraft({ yaml }: Draft, providers: Provider[], before?: Bot['config']): ImportedBot | string {
  try {
    const parsed = fromShortYaml(yaml, providers)
    return before ? { ...parsed, config: restoreFiles(parsed.config, before) } : parsed
  } catch (error) {
    return errorMessage(error)
  }
}

/** Whether a later draft is about the same bot. */
function isReplaced(draft: Draft, drafts: Draft[], providers: Provider[]): boolean {
  const nameOf = (other: Draft) => {
    const parsed = parseDraft(other, providers)
    return other.bot ?? (typeof parsed === 'string' ? null : parsed.config.name)
  }
  return drafts.some((other) => other.seq > draft.seq && nameOf(other) === nameOf(draft))
}

function DraftCard({ draft, chat, bots, providers, isReplaced: replaced, onSaved, onOpenBot, onEdit }: ConversationProps & { draft: Draft; isReplaced: boolean }) {
  const { busy, error, run: act } = useAction()
  const isOpen = draft.savedAs === null && !replaced
  const before = draft.bot === null ? null : bots.find((bot) => bot.config.name === draft.bot)
  const parsed = parseDraft(draft, providers, isOpen ? before?.config : undefined)
  if (typeof parsed === 'string') return <p className="entry error">This draft cannot be used any more: {parsed}</p>
  const { config } = parsed
  const saved = draft.savedAs === null ? null : bots.find(({ id }) => id === draft.savedAs)
  const reasons = before ? reviewReasons(before.config, config) : []
  const save = () =>
    act(async () => {
      await call('chats:save', { chatId: chat.id, draft: draft.seq })
      await onSaved()
    })
  return (
    <section className="entry card proposal" aria-label="Draft">
      <h2>{draft.bot === null ? `New bot: ${config.name}` : `Change to ${draft.bot}`}</h2>
      {isOpen && draft.bot === null && (
        <>
          <p>{config.kind === 'agent' ? 'An agent that picks its own steps' : `A workflow with ${config.workflow?.steps.length ?? 0} steps`}, using {config.model.modelId}.</p>
          <BotAccess config={config} />
          <details>
            <summary>Show the whole bot</summary>
            <pre className="diff">{toYaml(config, providers)}</pre>
          </details>
        </>
      )}
      {isOpen && before && (
        <>
          {reasons.length > 0 && (
            <ul className="problems">
              {reasons.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          )}
          <Diff before={toYaml(before.config, providers)} after={toYaml(config, providers)} />
        </>
      )}
      <ErrorNote message={error} />
      {draft.savedAs !== null ? (
        <div className="actions">
          <span className="ok">Saved</span>
          {saved && <button onClick={() => onOpenBot(saved.id)}>Open {saved.config.name}</button>}
        </div>
      ) : replaced ? (
        <p className="hint">There is a newer draft below</p>
      ) : (
        <div className="actions">
          <button className="primary" disabled={busy || chat.busy || (draft.bot !== null && !before)} onClick={() => void save()}>
            {draft.bot === null ? 'Create bot' : 'Save changes'}
          </button>
          {draft.bot === null && <button disabled={busy} onClick={() => onEdit(parsed)}>Edit it first</button>}
          {draft.bot !== null && !before && <span className="error">There is no bot called {draft.bot} any more</span>}
        </div>
      )}
    </section>
  )
}
