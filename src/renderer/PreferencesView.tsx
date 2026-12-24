import { useEffect, useState } from 'react'
import type { AppSettings } from '../shared/settings.ts'
import { call } from './api.ts'
import { BackupFields, SpaceFields } from './StorageFields.tsx'
import { ErrorNote, useAction } from './ui.tsx'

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
      {settings && <SpaceFields settings={settings} onChange={change} />}
      <BackupFields />
    </>
  )
}
