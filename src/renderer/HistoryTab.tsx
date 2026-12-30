import { useEffect, useState } from 'react'
import type { Bot } from '../shared/bot.ts'
import { toYaml } from '../shared/document.ts'
import type { Provider } from '../shared/provider.ts'
import type { BotVersion } from '../shared/workspace.ts'
import { call } from './api.ts'
import { Diff, ErrorNote, useAction } from './ui.tsx'

const ORIGIN = { folder: 'from its file', restore: 'restored', idea: 'from an idea' }

/** What every save of a bot changed, with a way back. */
export function HistoryTab({ bot, providers, dirty }: { bot: Bot; providers: Provider[]; dirty: boolean }) {
  const [versions, setVersions] = useState<BotVersion[] | null>(null)
  const [openSeq, setOpenSeq] = useState<number | null>(null)
  const { busy, error, run: act } = useAction()
  const load = () => act(async () => setVersions(await call('bots:versions', bot.id)))
  useEffect(() => void load(), [bot.updatedAt])
  if (!versions) return <ErrorNote message={error} />
  return (
    <>
      <ErrorNote message={error} />
      <ul className="list">
        {versions.map(({ seq, savedAt, from, config, tests }, index) => {
          const earlier = versions[index + 1]
          const isOpen = seq === openSeq
          return (
            <li key={seq}>
              <button aria-expanded={isOpen} onClick={() => setOpenSeq(isOpen ? null : seq)}>
                <strong>{new Date(savedAt).toLocaleString()}</strong>
                <span className="clip hint">{[index === 0 && 'Current', from && ORIGIN[from], !earlier && 'Oldest version', tests && `${tests.passed} of ${tests.total} tests passed`].filter(Boolean).join(', ')}</span>
              </button>
              {isOpen && (
                <div className="version">
                  {earlier ? <Diff before={toYaml(earlier.config, providers)} after={toYaml(config, providers)} /> : <pre className="diff">{toYaml(config, providers)}</pre>}
                  {index > 0 && (
                    <div className="actions">
                      <button
                        disabled={busy || dirty}
                        onClick={() => {
                          if (confirm('Go back to this version? The current one stays in the history.')) void act(async () => void (await call('bots:restore', { id: bot.id, seq })))
                        }}
                      >
                        Restore this version
                      </button>
                      {dirty && <span className="hint">Save or discard your changes first.</span>}
                    </div>
                  )}
                </div>
              )}
            </li>
          )
        })}
      </ul>
    </>
  )
}
