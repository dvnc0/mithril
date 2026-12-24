import { useState } from 'react'
import type { Bot } from '../shared/bot.ts'
import type { McpServer } from '../shared/mcp.ts'
import type { Secret } from '../shared/secret.ts'
import { needsUser, type FileState, type FolderFile, type FolderStatus, type ReviewChoice, type Workspace } from '../shared/workspace.ts'
import { call } from './api.ts'
import { NoticeFields } from './NoticeFields.tsx'
import { Diff, ErrorNote, Field, useAction } from './ui.tsx'
import { ImportReview } from './YamlEditor.tsx'

type Names = { bots: Bot[]; secrets: Secret[]; servers: McpServer[] }
type Props = Names & {
  /** Null for a new one. */
  workspace: Workspace | null
  status: FolderStatus | null
  canDelete: boolean
  onChanged: () => Promise<void>
  onCreated: (id: string) => void
  onDeleted: () => void
}

export function WorkspaceView({ workspace, status, canDelete, onChanged, onCreated, onDeleted, ...names }: Props) {
  const [name, setName] = useState(workspace?.name ?? '')
  const [folder, setFolder] = useState(workspace?.folder ?? null)
  const [review, setReview] = useState<ReviewChoice>(workspace?.review ?? 'risky')
  const [schedulesPaused, setSchedulesPaused] = useState(workspace?.schedulesPaused ?? false)
  const { busy, error, run: act } = useAction()
  const changed = !workspace || name !== workspace.name || folder !== workspace.folder || review !== workspace.review || schedulesPaused !== workspace.schedulesPaused
  const waiting = status?.files.filter(needsUser) ?? []
  const upToDate = (status?.files.length ?? 0) - waiting.length
  return (
    <>
      <header className="page-head">
        <h1>{workspace ? workspace.name : 'New workspace'}</h1>
      </header>
      {status && (
        <section className="stack" aria-label="Files">
          <ErrorNote message={status.problem} />
          {waiting.map((file) => (
            <FileCard key={file.path} file={file} workspaceId={status.workspaceId} onChanged={onChanged} {...names} />
          ))}
          {upToDate > 0 && <p className="hint">{upToDate === 1 ? '1 bot matches its file.' : `${upToDate} bots match their files.`}</p>}
        </section>
      )}
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault()
          void act(async () => {
            const saved = await call('workspaces:save', { ...(workspace && { id: workspace.id }), name, folder, review, schedulesPaused })
            setFolder(saved.folder)
            await onChanged()
            if (!workspace) onCreated(saved.id)
          })
        }}
      >
        <Field label="Name" hint="Bots in a workspace can hand work to each other. Secrets and connections can belong to one workspace or to all.">
          <input value={name} onChange={(event) => setName(event.target.value)} />
        </Field>
        <fieldset className="stack">
          <legend>Folder</legend>
          <p className="hint">
            Keeps each bot as a YAML file, for example in a git repository. Changes go both ways, so you can edit, commit and pull with your usual tools. Secret values are never written.
          </p>
          <div className="actions">
            <code className="path">{folder ?? 'No folder'}</code>
            <button
              type="button"
              disabled={busy}
              onClick={() => void act(async () => setFolder((await call('workspaces:chooseFolder')) ?? folder))}
            >
              Choose folder
            </button>
            {folder !== null && (
              <button type="button" className="quiet" onClick={() => setFolder(null)}>
                Unlink
              </button>
            )}
          </div>
          {folder !== null && folder !== workspace?.folder && <p className="warn">When you save, the bots of this workspace are written to this folder. Files already there wait for your review.</p>}
          {folder === null && workspace?.folder && <p className="hint">The files stay in the folder, but no longer follow the bots.</p>}
          <Field label="Changes to files" hint="New bots always wait. This setting stays on this computer, so a commit cannot change it.">
            <select value={review} onChange={(event) => setReview(event.target.value as ReviewChoice)}>
              <option value="risky">Wait for me only if a bot would get more access</option>
              <option value="all">Always wait for me</option>
            </select>
          </Field>
        </fieldset>
        <label className="check">
          <input type="checkbox" checked={schedulesPaused} onChange={(event) => setSchedulesPaused(event.target.checked)} />
          Pause the schedules and triggers of all bots here
        </label>
        <ErrorNote message={error} />
        <div className="actions">
          <button className="primary" disabled={busy || !changed}>
            {workspace ? 'Save workspace' : 'Create workspace'}
          </button>
          {workspace && canDelete && (
            <>
              <span className="spacer" />
              <button
                type="button"
                className="danger quiet"
                disabled={busy}
                onClick={() => {
                  if (!confirm(`Delete the workspace ${workspace.name}? Files in its folder stay.`)) return
                  void act(async () => {
                    await call('workspaces:delete', workspace.id)
                    onDeleted()
                    await onChanged()
                  })
                }}
              >
                Delete workspace
              </button>
            </>
          )}
        </div>
      </form>
      {workspace && <NoticeFields workspaceId={workspace.id} servers={names.servers} />}
    </>
  )
}

const TITLES: Record<FileState, string> = {
  synced: 'Up to date', review: 'Changed in the file', conflict: 'Changed in Mithril and in the file', new: 'New file', missing: 'The file is gone', error: 'The file cannot be used',
}

function FileCard({ file, workspaceId, onChanged, bots, secrets, servers }: Names & { file: FolderFile; workspaceId: string; onChanged: () => Promise<void> }) {
  const { path, name, botId, state, reasons, problem, before, after, config, hash } = file
  const { busy, error, run: act } = useAction()
  const settle = (use: 'file' | 'app') =>
    act(async () => {
      try {
        await call('folders:resolve', { workspaceId, path, hash, use })
      } finally {
        await onChanged()
      }
    })
  return (
    <section className="notice file-card" aria-label={path}>
      <div className="actions">
        <strong>{name}</strong>
        <span className="hint">{path}</span>
        <span className="warn">{TITLES[state]}</span>
      </div>
      {state === 'missing' && <p>The bot still works. If you switched branches, the file may come back. You can also write it again, or delete the bot.</p>}
      {reasons.length > 0 && (
        <ul>
          {reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      )}
      {state === 'new' && config && (
        <ImportReview
          config={config} missingProvider={null} secretNames={secrets.map((secret) => secret.name)} botNames={bots.map((bot) => bot.config.name)} serverNames={servers.map((server) => server.name)}
        />
      )}
      {state === 'new' && after !== null && (
        <details>
          <summary>Everything in the file</summary>
          <pre className="diff">{after}</pre>
        </details>
      )}
      {before !== null && after !== null && <Diff before={before} after={after} />}
      <ErrorNote message={problem} />
      <ErrorNote message={error} />
      <div className="actions">
        {(state === 'review' || state === 'conflict' || state === 'new') && (
          <button className="primary" disabled={busy || problem !== null} onClick={() => void settle('file')}>
            {state === 'new' ? 'Create this bot' : 'Use the file'}
          </button>
        )}
        {botId !== null && (
          <button
            disabled={busy}
            onClick={() => {
              if (state === 'missing' || confirm(`Overwrite ${path} with the bot as it is in Mithril?`)) void settle('app')
            }}
          >
            {state === 'missing' ? 'Write the file again' : 'Keep Mithril’s version'}
          </button>
        )}
      </div>
    </section>
  )
}
