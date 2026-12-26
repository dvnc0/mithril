import { useEffect, useState } from 'react'
import { SEARCH_SERVICES, type SearchService, type SearchSettings } from '../shared/search.ts'
import { call, onDataChanged } from './api.ts'
import { ErrorNote, Field, useAction } from './ui.tsx'

const ABOUT: Record<SearchService, string> = {
  brave: 'Needs an API key from Brave.', tavily: 'Needs an API key from Tavily.', searxng: 'A server you run yourself. It has to allow JSON answers.',
}

/** The one service that all bots search the web with. */
export function SearchCard() {
  const [saved, setSaved] = useState<SearchSettings | null>(null)
  const [service, setService] = useState<SearchService | ''>('')
  const [url, setUrl] = useState('')
  const [key, setKey] = useState('')
  const [message, setMessage] = useState<string | null>(null)
  const { busy, error, run: act } = useAction()
  const show = (settings: SearchSettings | null) => {
    setSaved(settings)
    setService(settings?.service ?? '')
    setUrl(settings?.url ?? '')
    setKey('')
  }
  useEffect(() => {
    const load = () => void act(async () => show(await call('search:get')))
    load()
    return onDataChanged(load)
  }, [])
  const keeps = saved?.service === service && saved.hasKey
  return (
    <form
      className="card search-card"
      aria-label="Web search"
      onSubmit={(event) => {
        event.preventDefault()
        void act(async () => {
          setMessage(null)
          show(await call('search:save', service === '' ? null : { service, url: service === 'searxng' ? url : null, ...(key && { key }) }))
          if (service === '') return setMessage('Web search is off')
          await call('search:test')
          setMessage('Web search works')
        })
      }}
    >
      <h2>Web search</h2>
      <p className="hint">Lets every bot search the web, unless you block it in the bot’s settings. Bots ask first, and what they search for goes to this service.</p>
      <Field label="Service" hint={service === '' ? undefined : ABOUT[service]}>
        <select value={service} onChange={(event) => setService(event.target.value as SearchService | '')}>
          <option value="">Off</option>
          {Object.entries(SEARCH_SERVICES).map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </Field>
      {service === 'searxng' && (
        <Field label="Server address">
          <input placeholder="http://localhost:8080" value={url} onChange={(event) => setUrl(event.target.value)} />
        </Field>
      )}
      {service !== '' && (
        <Field label={service === 'searxng' ? 'Search key (optional)' : 'Search key'} hint={keeps ? 'Leave blank to keep the stored key.' : 'Encrypted with your system keyring. Bots never see it.'}>
          <input type="password" autoComplete="off" value={key} onChange={(event) => setKey(event.target.value)} />
        </Field>
      )}
      <ErrorNote message={error} />
      <div className="actions">
        <button disabled={busy}>{service === '' ? 'Save' : 'Save and test search'}</button>
        {message && !error && <span className="hint" role="status">{message}</span>}
      </div>
    </form>
  )
}
