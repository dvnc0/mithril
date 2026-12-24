import { useEffect, useState } from 'react'
import type { AppSettings } from '../shared/settings.ts'
import type { BackupResult, StorageReport } from '../shared/upkeep.ts'
import { call } from './api.ts'
import { ErrorNote, Field, formatSize, useAction } from './ui.tsx'

const CHOICES = [7, 30, 90, 365]

export function SpaceFields({ settings, onChange }: { settings: AppSettings; onChange: (patch: Partial<AppSettings>) => void }) {
  const [report, setReport] = useState<StorageReport | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const { busy, error, run: act } = useAction()
  const load = async () => setReport(await call('storage:get'))
  useEffect(() => void act(load), [])
  const keep = (label: string, key: 'keepPicturesDays' | 'keepFilesDays') => (
    <Field label={label}>
      <select value={settings[key] ?? ''} onChange={(event) => onChange({ [key]: event.target.value ? Number(event.target.value) : null })}>
        <option value="">Keep forever</option>
        {[...new Set([...CHOICES, ...(settings[key] === null ? [] : [settings[key]])])].map((days) => (
          <option key={days} value={days}>
            Delete after {days} days
          </option>
        ))}
      </select>
    </Field>
  )
  return (
    <fieldset className="card form">
      <legend>Space</legend>
      <div className="stack">
        {report ? (
          <table className="figures">
            <tbody>
              <tr><td>Screenshots ({report.pictures.count.toLocaleString()})</td><td>{formatSize(report.pictures.bytes)}</td></tr>
              <tr><td>Files bots saved or were given ({report.files.count.toLocaleString()})</td><td>{formatSize(report.files.bytes)}</td></tr>
              <tr><td>Database, with the log</td><td>{formatSize(report.databaseBytes)}</td></tr>
              {report.computers.map(({ id, name, bytes }) => (
                <tr key={id}>
                  <td>
                    {name === null ? 'Computer of a bot that is gone' : `Computer of ${name}`}{' '}
                    {name === null && (
                      <button
                        type="button"
                        className="link"
                        disabled={busy}
                        onClick={() => {
                          if (confirm('Delete every file on this computer? No bot uses it. This cannot be undone.')) void act(async () => {
                            await call('storage:deleteComputer', id)
                            await load()
                          })
                        }}
                      >
                        Delete
                      </button>
                    )}
                  </td>
                  <td>{formatSize(bytes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="hint">{busy ? 'Measuring…' : ''}</p>
        )}
        {report?.problem && <p className="warn">The bots’ computers could not be measured: {report.problem}</p>}
        <div className="row">
          {keep('Screenshots', 'keepPicturesDays')}
          {keep('Saved files', 'keepFilesDays')}
        </div>
        <p className="hint">The log keeps every entry, also when its picture or file is gone. Files on the bots’ computers are not affected: each bot has a disk limit in its settings.</p>
        <div className="actions">
          <button
            type="button"
            disabled={busy || (settings.keepPicturesDays === null && settings.keepFilesDays === null)}
            onClick={() => void act(async () => {
              const { count, bytes } = await call('storage:clean')
              setMessage(count > 0 ? `Deleted ${count} ${count === 1 ? 'file' : 'files'}, ${formatSize(bytes)}` : 'Nothing is old enough')
              await load()
            })}
          >
            Delete old ones now
          </button>
          <span className="hint" role="status">{message ?? 'Otherwise this happens a few times a day'}</span>
        </div>
        <ErrorNote message={error} />
      </div>
    </fieldset>
  )
}

export function BackupFields() {
  const [result, setResult] = useState<BackupResult | null>(null)
  const { busy, error, run: act } = useAction()
  return (
    <fieldset className="card form">
      <legend>Backup</legend>
      <div className="stack">
        <p className="hint">
          Copies your bots, their memory, run history, settings and the files on their computers into a new folder. Keep it private: it holds everything your bots did, and any website sign-ins on
          their computers. Secrets and API keys in it can only be read with this computer’s keyring, so on another computer you have to enter them again.
        </p>
        <div className="actions">
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => void act(async () => {
              const folder = await call('workspaces:chooseFolder')
              if (folder !== null) setResult(await call('backup:create', folder))
            })}
          >
            {busy ? 'Working…' : 'Back up now'}
          </button>
          <button
            type="button"
            className="danger quiet"
            disabled={busy}
            onClick={() => void act(async () => {
              const folder = await call('workspaces:chooseFolder')
              if (folder === null || !confirm('Replace everything in Mithril with this backup? Runs in progress stop, and the files on your bots’ computers are replaced, which cannot be undone. Schedules and triggers will be paused. Mithril then starts again.')) return
              await call('backup:restore', { folder, reopen: true })
            })}
          >
            Restore a backup
          </button>
        </div>
        {result && (
          <p role="status">
            Saved in <code>{result.path}</code>
            {result.incomplete.length > 0 && <span className="warn"> These bots were in use or had files that could not be read, so their files may be incomplete: {result.incomplete.join(', ')}</span>}
          </p>
        )}
        <ErrorNote message={error} />
      </div>
    </fieldset>
  )
}
