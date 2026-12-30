import { useState } from 'react'
import { DEFAULT_IDEA_VOTES, type Bot, type BotConfig } from '../shared/bot.ts'
import type { BotConnection, McpServer } from '../shared/mcp.ts'
import type { PolicyChoice } from '../shared/policy.ts'
import type { Provider } from '../shared/provider.ts'
import type { ReferenceFile } from '../shared/reference.ts'
import type { Secret } from '../shared/secret.ts'
import { hasSoftware } from '../shared/software.ts'
import { AheadFields } from './AheadFields.tsx'
import { call } from './api.ts'
import { ModelChoice, RoutingFields } from './ModelFields.tsx'
import { ReferenceFields } from './ReferenceFields.tsx'
import { ScheduleFields } from './ScheduleFields.tsx'
import { TriggerFields } from './TriggerFields.tsx'
import { ErrorNote, Field, NumberField, useAction } from './ui.tsx'

type Props = {
  config: BotConfig; providers: Provider[]; secrets: Secret[]; servers: McpServer[]; saved: Bot | null
  onChange: (config: BotConfig) => void
  /** Takes an edit, because other settings can change while a file is being read. */
  onFiles: (edit: (files: ReferenceFile[]) => ReferenceFile[]) => void
}

export function BotForm({ config, providers, secrets, servers, saved, onChange, onFiles }: Props) {
  const update = (patch: Partial<BotConfig>) => onChange({ ...config, ...patch })
  const setPolicy = (patch: Partial<BotConfig['policy']>) => update({ policy: { ...config.policy, ...patch } })
  const setLimit = (patch: Partial<BotConfig['limits']>) => update({ limits: { ...config.limits, ...patch } })
  const setSandbox = (patch: Partial<BotConfig['sandbox']>) => update({ sandbox: { ...config.sandbox, ...patch } })

  const { software } = config.sandbox
  const setAlways = (patch: Partial<BotConfig['always']>) => update({ always: { ...config.always, ...patch } })

  return (
    <>
      <Field label="Name">
        <input value={config.name} onChange={(event) => update({ name: event.target.value })} />
      </Field>
      <div className="kinds" role="radiogroup" aria-label="Kind of bot">
        <label>
          <input type="radio" name="kind" checked={config.kind === 'agent'} onChange={() => update({ kind: 'agent' })} />
          <strong>Agent</strong>
          <span className="hint">Works out its own steps for each task</span>
        </label>
        <label>
          <input
            type="radio"
            name="kind"
            checked={config.kind === 'workflow'}
            onChange={() => update({ kind: 'workflow', workflow: config.workflow ?? { steps: [], edges: [] } })}
          />
          <strong>Workflow</strong>
          <span className="hint">Follows steps you draw on the Steps tab</span>
        </label>
      </div>
      <Field
        label="Instructions"
        hint={config.kind === 'agent' ? 'Standing guidance for every run. You give the specific task when you start one.' : 'Standing guidance for every agent step.'}
      >
        <textarea rows={7} value={config.instructions} onChange={(event) => update({ instructions: event.target.value })} />
      </Field>
      <ReferenceFields config={config} onChange={onFiles} />
      <ModelChoice value={config.model} providers={providers} onChange={(model) => update({ model })} />
      <RoutingFields config={config} providers={providers} onChange={(routing) => update({ routing })} />
      <fieldset className="card">
        <legend>Computer</legend>
        <div className="row">
          <NumberField label="Memory (MB)" value={config.sandbox.memoryMb} step={256} onChange={(memoryMb) => setSandbox({ memoryMb })} />
          <NumberField label="CPUs" value={config.sandbox.cpus} step={0.25} onChange={(cpus) => setSandbox({ cpus })} />
          <NumberField label="Disk (GB)" value={config.sandbox.diskGb} step={1} onChange={(diskGb) => setSandbox({ diskGb })} />
        </div>
        <details className="nested" open={hasSoftware(software) || undefined}>
          <summary>Software</summary>
          <div className="stack">
            <p className="hint">Installed before the bot’s next run, which takes a few minutes the first time. One package per line.</p>
            <Field label="Debian packages">
              <LinesInput value={software.apt} separator={/[\s,]+/} placeholder={'ffmpeg\nimagemagick'} onChange={(apt) => setSandbox({ software: { ...software, apt } })} />
            </Field>
            <Field label="Python packages">
              <LinesInput value={software.pip} separator={/[\s,]+/} placeholder={'pandas\nopenpyxl==3.1.5'} onChange={(pip) => setSandbox({ software: { ...software, pip } })} />
            </Field>
            <Field label="Node packages" hint="In TypeScript steps: await import('cheerio')">
              <LinesInput value={software.npm} separator={/[\s,]+/} placeholder={'cheerio'} onChange={(npm) => setSandbox({ software: { ...software, npm } })} />
            </Field>
          </div>
        </details>
      </fieldset>
      <fieldset className="card">
        <legend>Access</legend>
        <div className="stack">
          <Field label="Allowed sites" hint="One per line. Use *.example.com to include subdomains.">
            <LinesInput value={config.network.allow} separator={/[\s,]+/} onChange={(allow) => update({ network: { allow } })} />
          </Field>
          <PolicyField label="Other sites" value={config.policy['network.newDomain']} onChange={(choice) => setPolicy({ 'network.newDomain': choice })} />
          {config.policy['network.newDomain'] === 'ask' && (
            <label className="check">
              <input
                type="checkbox"
                checked={config.policy['network.pageContent'] === 'allow'}
                onChange={(event) => setPolicy({ 'network.pageContent': event.target.checked ? 'allow' : 'deny' })}
              />
              <span>
                Let web pages load content from any public site{' '}
                <span className="hint">Pages work fully, but a bot misled by a page could send data to any site through the browser</span>
              </span>
            </label>
          )}
          <PolicyField label="Shell commands" value={config.policy.shell} onChange={(shell) => setPolicy({ shell })} />
          {config.policy.shell !== 'deny' && (
            <details className="nested" open={config.commands.only.length + config.commands.never.length > 0 || undefined}>
              <summary>Limit which commands</summary>
              <Field label="Only these commands" hint="One per line. Blank allows any. git covers git status, git push and so on. Add cd if the bot needs to change folders.">
                <LinesInput value={config.commands.only} separator={/\n/} placeholder={'git\nnpm test'} onChange={(only) => update({ commands: { ...config.commands, only } })} />
              </Field>
              <Field label="Never these commands" hint="One per line. * stands for any text, so *.env covers every command that mentions a .env file.">
                <LinesInput value={config.commands.never} separator={/\n/} placeholder={'*.env\ngit push'} onChange={(never) => update({ commands: { ...config.commands, never } })} />
              </Field>
              <p className="hint">
                Blocking commands stops the usual ways, but a determined bot can often find another. The first list is much stricter.
                {config.policy.computer !== 'deny' && ' A bot that can use the mouse and keyboard can type in a terminal, which these lists do not cover.'}
              </p>
            </details>
          )}
          <PolicyField label="Web browser" value={config.policy.browser} onChange={(browser) => setPolicy({ browser })} />
          <PolicyField label="Web search" hint="Set up a search service on the Connections page first" value={config.policy['web.search']} onChange={(choice) => setPolicy({ 'web.search': choice })} />
          <PolicyField
            label="Mouse and keyboard"
            hint="Needs a model that can read images"
            value={config.policy.computer}
            onChange={(computer) => setPolicy({ computer })}
          />
          <PolicyField label="Using a secret" value={config.policy['secrets.use']} onChange={(choice) => setPolicy({ 'secrets.use': choice })} />
          <div role="group" aria-label="Secrets this bot may use">
            <span className="field-label">Secrets this bot may use</span>
            {secrets.length === 0 && <p className="hint">Add secrets on the Secrets page first.</p>}
            {secrets.map(({ name, hosts }) => (
              <label key={name} className="check">
                <input
                  type="checkbox"
                  checked={config.secrets.includes(name)}
                  onChange={(event) =>
                    update({ secrets: event.target.checked ? [...config.secrets, name] : config.secrets.filter((other) => other !== name) })
                  }
                />
                <code>{name}</code> <span className="hint">also allows reaching {hosts.join(', ')}</span>
              </label>
            ))}
          </div>
          <details className="nested" open={Object.values(config.always).some((list) => list.length > 0) || undefined}>
            <summary>Allowed without asking</summary>
            <div className="stack">
              <p className="hint">“Always allow” adds to these lists. They only count where the bot has to ask first, and never open what you block.</p>
              <Field label="Commands" hint="One per line. Each covers only that exact command. * stands for any text.">
                <LinesInput value={config.always.commands} separator={/\n/} placeholder="git status" onChange={(commands) => setAlways({ commands })} />
              </Field>
              <Field label="Secrets" hint="One per line">
                <LinesInput value={config.always.secrets} separator={/[\s,]+/} onChange={(names) => setAlways({ secrets: names })} />
              </Field>
              <Field label="Connected tools" hint="One per line, like github__list_issues">
                <LinesInput value={config.always.tools} separator={/[\s,]+/} onChange={(tools) => setAlways({ tools })} />
              </Field>
            </div>
          </details>
        </div>
      </fieldset>
      <fieldset className="card">
        <legend>Connections</legend>
        <div className="stack">
          {servers.length === 0 && <p className="hint">Add MCP servers on the Connections page to give this bot more tools.</p>}
          {servers.map((server) => (
            <ConnectionChoice
              key={server.id}
              server={server}
              value={config.connections.find((other) => other.server === server.name)}
              onChange={(value) => update({ connections: [...config.connections.filter((other) => other.server !== server.name), ...(value ? [value] : [])] })}
            />
          ))}
          {servers.length > 0 && <PolicyField label="Using a connected tool" value={config.policy['mcp.use']} onChange={(choice) => setPolicy({ 'mcp.use': choice })} />}
        </div>
      </fieldset>
      <fieldset className="card">
        <legend>Limits per run</legend>
        <div className="stack">
          <div className="row">
            <NumberField label="Agent turns" value={config.limits.maxTurns} step={1} onChange={(maxTurns) => setLimit({ maxTurns })} />
            <NumberField label="Tokens" value={config.limits.maxTokens} step={1000} onChange={(maxTokens) => setLimit({ maxTokens })} />
            <NumberField label="Minutes" value={config.limits.maxMinutes} step={1} onChange={(maxMinutes) => setLimit({ maxMinutes })} />
          </div>
          <div className="row">
            <Field label="Cost ($)" hint="Blank for no limit">
              <input
                type="number"
                step="any"
                value={config.limits.maxCostUsd ?? ''}
                onChange={(event) => setLimit({ maxCostUsd: Number.isNaN(event.target.valueAsNumber) ? null : event.target.valueAsNumber })}
              />
            </Field>
            <Field label="Longest answer (tokens)" hint="Blank: up to 16,000 on OpenRouter, no limit elsewhere">
              <input
                type="number"
                value={config.limits.maxAnswerTokens ?? ''}
                onChange={(event) => setLimit({ maxAnswerTokens: Number.isNaN(event.target.valueAsNumber) ? null : event.target.valueAsNumber })}
              />
            </Field>
            <Field label="Wait for an answer (hours)" hint="Then what it asked for counts as refused. Blank: it waits until you answer, and does nothing else meanwhile">
              <input
                type="number"
                step="any"
                value={config.limits.maxWaitHours ?? ''}
                onChange={(event) => setLimit({ maxWaitHours: Number.isNaN(event.target.valueAsNumber) ? null : event.target.valueAsNumber })}
              />
            </Field>
          </div>
        </div>
      </fieldset>
      <fieldset className="card">
        <legend>Ideas from the bot</legend>
        <div className="stack">
          <label className="check">
            <input type="checkbox" checked={config.ideaVotes !== null} onChange={(event) => update({ ideaVotes: event.target.checked ? DEFAULT_IDEA_VOTES : null })} />
            <span>
              Let the bot suggest improvements to its own setup <span className="hint">Its later runs vote for ideas that would have helped them. Nothing changes by itself</span>
            </span>
          </label>
          {config.ideaVotes !== null && <NumberField label="Votes before an idea is proposed" value={config.ideaVotes} step={1} onChange={(ideaVotes) => update({ ideaVotes })} />}
        </div>
      </fieldset>
      <fieldset className="card">
        <legend>Folder for files</legend>
        <SaveToField value={config.saveTo} onChange={(saveTo) => update({ saveTo })} />
      </fieldset>
      <fieldset className="card">
        <legend>Schedule</legend>
        <ScheduleFields config={config} onChange={(schedule) => update({ schedule })} />
      </fieldset>
      <fieldset className="card">
        <legend>Trigger</legend>
        <TriggerFields config={config} servers={servers} saved={saved} onChange={(trigger) => update({ trigger })} />
      </fieldset>
      {(config.schedule || config.trigger) && <AheadFields config={config} saved={saved} servers={servers} secrets={secrets} onChange={onChange} />}
    </>
  )
}

/** A folder that gets a copy of what the bot saves. */
function SaveToField({ value, onChange }: { value: string | null; onChange: (value: string | null) => void }) {
  const { busy, error, run: act } = useAction()
  return (
    <div className="stack">
      <p className="hint">You can always download the files a bot saves from its run. Choose a folder to get a copy of each one there too. Nothing in it is replaced, and the bot cannot see it.</p>
      <div className="actions">
        <code className="path">{value ?? 'No folder'}</code>
        {value !== null && (
          <button type="button" className="quiet" onClick={() => onChange(null)}>
            Stop copying
          </button>
        )}
        <button type="button" disabled={busy} onClick={() => void act(async () => onChange((await call('workspaces:chooseFolder')) ?? value))}>
          Choose where to save
        </button>
      </div>
      <ErrorNote message={error} />
    </div>
  )
}

/** A list edited as text. The text is kept as typed, so blank lines do not vanish while editing. */
function LinesInput({ value, separator, placeholder, onChange }: { value: string[]; separator: RegExp; placeholder?: string; onChange: (value: string[]) => void }) {
  const [text, setText] = useState(() => value.join('\n'))
  const read = (typed: string) => typed.split(separator).map((line) => line.trim()).filter(Boolean)
  // Something else can add to the list, such as allowing things ahead of time.
  const isCurrent = JSON.stringify(read(text)) === JSON.stringify(value)
  return (
    <textarea
      rows={3}
      value={isCurrent ? text : value.join('\n')}
      placeholder={placeholder}
      onChange={(event) => {
        setText(event.target.value)
        onChange(read(event.target.value))
      }}
    />
  )
}

function ConnectionChoice({ server, value, onChange }: { server: McpServer; value: BotConnection | undefined; onChange: (value: BotConnection | null) => void }) {
  const all = server.tools.map(({ name }) => name)
  const chosen = value?.tools ?? all
  const toggle = (name: string, on: boolean) => {
    const tools = all.filter((other) => (other === name ? on : chosen.includes(other)))
    onChange({ server: server.name, tools: tools.length === all.length ? null : tools })
  }
  return (
    <div>
      <label className="check">
        <input type="checkbox" checked={value !== undefined} onChange={(event) => onChange(event.target.checked ? { server: server.name, tools: null } : null)} />
        <strong>{server.name}</strong> <span className="hint">{all.length === 0 ? 'no tools loaded yet' : value ? `${chosen.length} of ${all.length} tools` : `${all.length} tools`}</span>
      </label>
      {value && all.length > 0 && (
        <details className="nested">
          <summary>Choose tools</summary>
          {server.tools.map(({ name, description }) => (
            <label key={name} className="check" title={description}>
              <input type="checkbox" checked={chosen.includes(name)} onChange={(event) => toggle(name, event.target.checked)} />
              <code>{name}</code> <span className="hint clip">{description.split('\n')[0]}</span>
            </label>
          ))}
        </details>
      )}
    </div>
  )
}

function PolicyField(props: { label: string; hint?: string; value: PolicyChoice; onChange: (choice: PolicyChoice) => void }) {
  return (
    <label className="policy">
      <span>
        <span className="field-label">{props.label}</span>
        {props.hint && <span className="hint"> {props.hint}</span>}
      </span>
      <select value={props.value} onChange={(event) => props.onChange(event.target.value as PolicyChoice)}>
        <option value="allow">Allow</option>
        <option value="ask">Ask me first</option>
        <option value="deny">Block</option>
      </select>
    </label>
  )
}
