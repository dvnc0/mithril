import { useEffect, useState, type ReactNode } from 'react'
import type { CommandHelp } from '../shared/ipc.ts'
import { call } from './api.ts'
import { ErrorNote, useAction } from './ui.tsx'

/** Tools that decide things the user may want to keep to themselves. */
const ASK_FIRST = JSON.stringify({ permissions: { ask: ['mcp__mithril__approval_decide', 'mcp__mithril__idea_accept', 'mcp__mithril__idea_deny', 'mcp__mithril__idea_reopen', 'mcp__mithril__run_allow_site', 'mcp__mithril__bot_save', 'mcp__mithril__folder_resolve', 'mcp__mithril__workspace_save'] } }, null, 2)

/** Quoted only when needed, so that the usual path stays easy to read. */
const shellWord = (text: string) => (/^[\w/.@+-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`)

export function HelpView() {
  const [help, setHelp] = useState<CommandHelp | null>(null)
  const { error, run: act } = useAction()
  useEffect(() => void act(async () => setHelp(await call('system:help'))), [])
  const cli = shellWord(help?.cliPath ?? '')
  return (
    <>
      <header className="page-head">
        <h1>Help</h1>
      </header>
      <ErrorNote message={error} />
      {help && (
        <div className="form help">
          <p>
            Everything you can do in this window also works from a terminal, and an AI assistant such as Claude Code can do it for you. Mithril
            has to be open.
          </p>
          <Topic title="Use an AI assistant (MCP)">
            <p>Run this once in a terminal, then start a new Claude Code session:</p>
            <Snippet label="Claude Code setup" text={`claude mcp add --scope user mithril -- node ${cli} mcp`} />
            <p>Then ask for what you want, for example:</p>
            <ul>
              <li>“Build a Mithril bot that sums up my open GitHub issues every morning, and test it.”</li>
              <li>“Why did the last run of Issue digest fail? Fix the bot and run it again.”</li>
              <li>“Which of my bots are waiting for me, and what do they want?”</li>
            </ul>
            <p className="hint">
              For another assistant that supports MCP, add a server that runs the command <code>node</code> with the arguments <code>{cli}</code> and <code>mcp</code>.
            </p>
          </Topic>
          <Topic title="Decide what the assistant may do alone">
            <p>
              An assistant can approve what a bot asks for, and change what a bot is allowed to do. To make Claude Code check with you first, add this
              to <code>~/.claude/settings.json</code>:
            </p>
            <Snippet label="Claude Code permissions" text={ASK_FIRST} />
            <p className="hint">Run logs show which decisions were made by an assistant or a command. Bots themselves can never use these tools.</p>
          </Topic>
          <Topic title="Use the command line">
            <p>Run this once to make the <code>mithril</code> command available:</p>
            <Snippet label="Command setup" text={`mkdir -p ~/.local/bin && ln -s ${cli} ~/.local/bin/mithril`} />
            <p>Then, for example:</p>
            <Snippet
              label="Command examples"
              text={['mithril bot list', 'mithril run start "Issue digest" --wait-sec 300', 'mithril approval list', 'mithril help run start'].join('\n')}
            />
          </Topic>
          <Topic title="Keep secrets out of chats">
            <p>Do not paste keys into an assistant’s chat. Add them on the Secrets page, or from a file that holds only the value:</p>
            <Snippet label="Secret example" text="mithril secret save GITHUB_TOKEN --hosts api.github.com --value-file token.txt" />
          </Topic>
          <Topic title="All commands">
            <p className="hint">Assistants see the same commands, with _ instead of spaces and hyphens, such as run_start.</p>
            <div>
              {help.commands.map(({ name, usage }) => (
                <details key={name}>
                  <summary>
                    <code>{name}</code>
                  </summary>
                  <pre>{usage}</pre>
                </details>
              ))}
            </div>
          </Topic>
        </div>
      )}
    </>
  )
}

const Topic = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="card stack">
    <h2>{title}</h2>
    {children}
  </section>
)

function Snippet({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false)
  const { error, run: act } = useAction()
  return (
    <div className="snippet" role="group" aria-label={label}>
      <pre>{text}</pre>
      <button
        type="button"
        onClick={() =>
          void act(async () => {
            await call('system:copy', text)
            setCopied(true)
            setTimeout(() => setCopied(false), 2000)
          })
        }
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
      <ErrorNote message={error} />
    </div>
  )
}
