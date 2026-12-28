import { useEffect, useState } from 'react'
import { alwaysStops, describeAhead, foreseen } from '../shared/ahead.ts'
import { withStanding, type Standing } from '../shared/always.ts'
import type { Bot, BotConfig } from '../shared/bot.ts'
import type { McpServer } from '../shared/mcp.ts'
import type { Secret } from '../shared/secret.ts'
import { call } from './api.ts'

type Props = { config: BotConfig; saved: Bot | null; servers: McpServer[]; secrets: Secret[]; onChange: (config: BotConfig) => void }

/** What a bot that starts by itself would stop to ask for, to be allowed while the user is here. */
export function AheadFields({ config, saved, servers, secrets, onChange }: Props) {
  const [earlier, setEarlier] = useState<Standing[]>([])
  const id = saved?.id
  useEffect(() => {
    // Without it, the list still has what the settings show.
    if (id) call('bots:asked', id).then(setEarlier, () => {})
  }, [id])
  const asks = foreseen(config, { servers, secrets }, earlier)
  const stops = alwaysStops(config)
  if (asks.length === 0 && stops.length === 0) return null
  return (
    <fieldset className="card">
      <legend>Allow ahead of time</legend>
      <div className="stack">
        {asks.length > 0 && (
          <>
            <p className="hint">When this bot starts by itself, you may not be there to answer. It would probably stop to ask for these, going by its settings and earlier runs. Anything else still asks.</p>
            <ul className="tools" aria-label="Probably asked for">
              {asks.map((standing) => (
                <li key={JSON.stringify(standing)} className="ahead">
                  <span>{describeAhead(standing)}</span>
                  <button type="button" onClick={() => onChange(withStanding(config, standing))}>
                    Allow
                  </button>
                </li>
              ))}
            </ul>
            {asks.length > 1 && (
              <div className="actions">
                <button type="button" onClick={() => onChange(asks.reduce(withStanding, config))}>
                  Allow all {asks.length}
                </button>
              </div>
            )}
          </>
        )}
        {stops.length > 0 && <p className="hint">It always waits for you at: {stops.join(', ')}. “Wait for an answer” under Limits per run says for how long.</p>}
      </div>
    </fieldset>
  )
}
