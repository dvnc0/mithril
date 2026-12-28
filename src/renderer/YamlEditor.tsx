import { useState } from 'react'
import { defaultBot, handoffTargets, type BotConfig } from '../shared/bot.ts'
import { fromYaml, toYaml } from '../shared/document.ts'
import { errorMessage } from '../shared/errors.ts'
import type { Provider } from '../shared/provider.ts'
import { describeTrigger } from '../shared/trigger.ts'
import { describeSchedule } from '../shared/schedule.ts'
import { hasSoftware, softwareList } from '../shared/software.ts'
import { ErrorNote } from './ui.tsx'

type Props = { config: BotConfig; providers: Provider[]; onChange: (config: BotConfig) => void; onValid: (valid: boolean) => void }

/** The bot as text. Edits reach the form and canvas as soon as the text is a valid bot. */
export function YamlEditor({ config, providers, onChange, onValid }: Props) {
  const [text, setText] = useState(() => toYaml(config, providers))
  const [error, setError] = useState<string | null>(null)
  const edit = (next: string) => {
    setText(next)
    try {
      const { config: parsed, missingProvider } = fromYaml(next, providers)
      if (missingProvider !== null) throw new Error(`There is no provider called “${missingProvider}”`)
      onChange(parsed)
      setError(null)
      onValid(true)
    } catch (failure) {
      setError(errorMessage(failure))
      onValid(false)
    }
  }
  const download = () => {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/yaml' }))
    const link = document.createElement('a')
    link.href = url
    link.download = `${config.name.replace(/[^\w-]+/g, '-') || 'bot'}.yaml`
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }
  return (
    <div className="yaml">
      <textarea aria-label="Bot as YAML" spellCheck={false} value={text} onChange={(event) => edit(event.target.value)} />
      <ErrorNote message={error} />
      <div className="actions">
        <button type="button" disabled={error !== null} onClick={download}>
          Export to a file
        </button>
        <span className="hint">Secret names are included, but never their values.</span>
      </div>
    </div>
  )
}

/** What an imported bot would be able to do, so the user can judge it before creating it. */
export function ImportReview({ config, missingProvider, secretNames, botNames, serverNames }: {
  config: BotConfig; missingProvider: string | null; secretNames: string[]; botNames: string[]; serverNames: string[]
}) {
  const missingSecrets = config.secrets.filter((name) => !secretNames.includes(name))
  const missingServers = config.connections.map(({ server }) => server).filter((name) => !serverNames.includes(name))
  const missingBots = [...new Set(handoffTargets(config))].filter((name) => !botNames.includes(name))
  const steps = config.kind === 'workflow' ? (config.workflow?.steps.length ?? 0) : 0
  return (
    <section className="notice" aria-label="Review imported bot">
      <strong>Review this bot before you create it</strong>
      <p>Nothing has been saved yet. {steps > 0 && `See its ${steps === 1 ? 'step' : `${steps} steps`} on the Steps tab.`}</p>
      <BotAccess config={config} />
      {missingProvider !== null && <p className="error">You have no provider called “{missingProvider}”. Choose one below.</p>}
      {missingSecrets.length > 0 && <p className="error">Add these secrets first, or remove them on the YAML tab: {missingSecrets.join(', ')}.</p>}
      {missingServers.length > 0 && <p className="error">Add these connections first, or remove them on the YAML tab: {missingServers.join(', ')}.</p>}
      {missingBots.length > 0 && <p className="error">Create or import these bots first: {missingBots.join(', ')}.</p>}
    </section>
  )
}

/** What a bot could reach and do, and what starts it. */
export function BotAccess({ config }: { config: BotConfig }) {
  const { policy, network, secrets, commands, always } = config
  const safest = defaultBot().policy
  const open = [
    policy.shell === 'allow' && (commands.only.length > 0 ? `Run ${commands.only.join(', ')} on its own computer without asking` : 'Run commands on its own computer without asking'),
    policy.computer === 'allow' && 'Use the mouse and keyboard of its own computer without asking',
    policy['network.newDomain'] === 'allow' && 'Reach any public website without asking',
    policy['network.pageContent'] === 'allow' && policy['network.newDomain'] === 'ask' && 'Load page content from any public website without asking',
    policy['secrets.use'] === 'allow' && secrets.length > 0 && 'Use its secrets without asking',
    policy['mcp.use'] === 'allow' && config.connections.length > 0 && 'Use its connected tools without asking',
    policy['web.search'] === 'allow' && 'Search the web without asking',
    policy.shell === 'ask' && always.commands.length > 0 && `Run ${always.commands.join(', ')} without asking`,
    policy['secrets.use'] === 'ask' && always.secrets.length > 0 && `Use ${always.secrets.join(', ')} without asking`,
    policy['mcp.use'] === 'ask' && always.tools.length > 0 && `Use ${always.tools.join(', ')} without asking`,
  ].filter((line) => line !== false)
  const risky = policy['network.newDomain'] === 'allow' || policy['network.pageContent'] !== safest['network.pageContent'] || policy['secrets.use'] === 'allow' || (policy['mcp.use'] === 'allow' && config.connections.length > 0) || Object.values(always).some((list) => list.length > 0)
  return (
    <dl>
      <dt>Sites it may reach</dt>
      <dd>{network.allow.join(', ') || 'None listed'}</dd>
      <dt>Secrets it may use</dt>
      <dd>{secrets.join(', ') || 'None'}</dd>
      {config.connections.length > 0 && (
        <>
          <dt>Connections it may use</dt>
          <dd>{config.connections.map(({ server, tools }) => (tools ? `${server} (${tools.join(', ')})` : `${server} (all tools)`)).join(', ')}</dd>
        </>
      )}
      {hasSoftware(config.sandbox.software) && (
        <>
          <dt>Software it installs</dt>
          <dd>{softwareList(config.sandbox.software).join(', ')}</dd>
        </>
      )}
      {config.files.length > 0 && (
        <>
          <dt>Reference files it reads</dt>
          <dd>{config.files.map(({ name, use }) => (use === 'lookup' ? `${name} (when needed)` : name)).join(', ')}</dd>
        </>
      )}
      {commands.never.length > 0 && (
        <>
          <dt>Commands it may not run</dt>
          <dd>{commands.never.join(', ')}</dd>
        </>
      )}
      <dt>Allowed without asking</dt>
      <dd className={risky ? 'error' : undefined}>{open.join('. ') || 'Nothing'}</dd>
      {config.schedule && (
        <>
          <dt>Runs by itself</dt>
          <dd>{describeSchedule(config.schedule)}</dd>
        </>
      )}
      {config.trigger && (
        <>
          <dt>Starts by itself when</dt>
          <dd>{describeTrigger(config.trigger)}{config.trigger.type === 'folder' && ', which lets it read those files'}</dd>
        </>
      )}
      {config.saveTo !== null && (
        <>
          <dt>Puts the files it saves into</dt>
          <dd>{config.saveTo}</dd>
        </>
      )}
      {handoffTargets(config).length > 0 && (
        <>
          <dt>Hands work to</dt>
          <dd>{handoffTargets(config).join(', ')}</dd>
        </>
      )}
    </dl>
  )
}
