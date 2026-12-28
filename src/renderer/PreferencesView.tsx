import { useEffect, useState } from 'react'
import type { AppSettings } from '../shared/settings.ts'
import { call } from './api.ts'
import { BackupFields, SpaceFields } from './StorageFields.tsx'
import { ErrorNote, Field, useAction } from './ui.tsx'

export function PreferencesView() {
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const { busy, error, run: act } = useAction()
  useEffect(() => void act(async () => setSettings(await call('settings:get'))), [])
  const change = (patch: Partial<AppSettings>) => {
    if (!settings) return
    const next = { ...settings, ...patch }
    // Shown at once, and put back if it could not be saved.
    setSettings(next)
    void act(async () => {
      try {
        setSettings(await call('settings:save', next))
      } catch (failure) {
        setSettings(settings)
        throw failure
      }
    })
  }
  return (
    <>
      <header className="page-head">
        <h1>Preferences</h1>
      </header>
      <ErrorNote message={error} />
      {settings && (
        <fieldset className="card form">
          <legend>Running in the background</legend>
          <label className="check">
            <input type="checkbox" disabled={busy} checked={settings.background} onChange={(event) => change({ background: event.target.checked })} />
            <span>
              Keep running when the window is closed <span className="hint">Schedules go on. Open or quit Mithril from its icon in the top bar, or start it again to see the window</span>
            </span>
          </label>
          <label className="check">
            <input type="checkbox" disabled={busy || !settings.background} checked={settings.startAtLogin} onChange={(event) => change({ startAtLogin: event.target.checked })} />
            <span>
              Start when I log in <span className="hint">In the background, without opening the window</span>
            </span>
          </label>
        </fieldset>
      )}
      {settings && (
        <fieldset className="card form">
          <legend>Running at the same time</legend>
          <Field label="Most bots at once" hint="When this many are running, bots with a schedule or trigger wait for their turn. Those you start yourself, tests and handoffs start anyway. Runs that wait for you do not count.">
            <select value={settings.maxRunning ?? ''} disabled={busy} onChange={(event) => change({ maxRunning: event.target.value ? Number(event.target.value) : null })}>
              {[...new Set([1, 2, 3, 4, 6, 8, 12, 16, ...(settings.maxRunning === null ? [] : [settings.maxRunning])])].toSorted((a, b) => a - b).map((count) => (
                <option key={count}>{count}</option>
              ))}
              <option value="">No limit</option>
            </select>
          </Field>
        </fieldset>
      )}
      {settings && <SpaceFields settings={settings} onChange={change} />}
      <BackupFields />
    </>
  )
}
