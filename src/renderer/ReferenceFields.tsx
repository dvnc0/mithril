import { useState } from 'react'
import type { BotConfig } from '../shared/bot.ts'
import { addFiles, checkSize, FILE_USES, FileUse, readReference, referenceProblem, referenceTokens, tokensOf, type ReferenceFile } from '../shared/reference.ts'
import { ErrorNote, useAction } from './ui.tsx'

type Props = { config: BotConfig; onChange: (edit: (files: ReferenceFile[]) => ReferenceFile[]) => void }

/** Text files that go along with the instructions, or that the bot looks things up in. */
export function ReferenceFields({ config, onChange }: Props) {
  const { files, limits, policy, commands } = config
  const [use, setUse] = useState<FileUse>('always')
  const { busy, error, run: act } = useAction()
  const tokens = referenceTokens(files)
  const looksUp = files.some((file) => file.use === 'lookup')
  const calls = Math.floor(limits.maxTokens / Math.max(tokens, 1))
  const add = (chosen: File[]) =>
    act(async () => {
      const added = await Promise.all(
        chosen.map(async (file) => {
          checkSize(file.name, file.size)
          return readReference(file.name, new Uint8Array(await file.arrayBuffer()))
        }),
      )
      // A newer version of a file is used like the one before.
      const place = (current: ReferenceFile[]) => addFiles(current, added, (known) => known?.use ?? use)
      const problem = referenceProblem(place(files))
      if (problem) throw new Error(problem)
      onChange(place)
    })
  return (
    <fieldset
      className="card"
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault()
        void add([...event.dataTransfer.files])
      }}
    >
      <legend>Reference files</legend>
      <div className="stack">
        <p className="hint">
          Texts for the bot to know, such as API docs. Include short ones it always needs: every model call{config.kind === 'workflow' && ' of an agent step'} sends them. Let it look up long ones: they are on its computer, and it
          searches them when needed.
        </p>
        {files.length > 0 && (
          <ul className="list" aria-label="Reference files">
            {files.map((file) => (
              <li key={file.name} className="reference">
                <details>
                  <summary>
                    <strong>{file.name}</strong> <span className="hint">about {tokensOf(file.text).toLocaleString('en')} tokens</span>
                  </summary>
                  <pre>{file.text}</pre>
                </details>
                <UseSelect label={`When to read ${file.name}`} value={file.use} onChange={(next) => onChange((current) => current.map((other) => (other.name === file.name ? { ...other, use: next } : other)))} />
                <button type="button" aria-label={`Remove ${file.name}`} onClick={() => onChange((current) => current.filter(({ name }) => name !== file.name))}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        <ErrorNote message={error} />
        <div className="actions">
          <label className="button" aria-disabled={busy}>
            Add files
            <input
              type="file"
              multiple
              disabled={busy}
              onChange={(event) => {
                void add([...(event.target.files ?? [])])
                event.target.value = ''
              }}
            />
          </label>
          <label className="new-files">
            <span className="hint">New files:</span>
            <UseSelect value={use} onChange={setUse} />
          </label>
          <span className="spacer" />
          {tokens > 0 && <span className="hint">About {tokens.toLocaleString('en')} tokens in every call</span>}
        </div>
        {looksUp && policy.shell === 'ask' && <p className="warn">Shell commands ask you first, so the bot will ask for each search in its files.</p>}
        {looksUp && policy.shell !== 'deny' && commands.only.length > 0 && <p className="warn">This bot may only run certain commands. To search its files, it needs some like grep, sed and cat.</p>}
        {looksUp && policy.shell === 'deny' && <p className="warn">Shell commands are blocked, and the bot needs them to look things up.</p>}
        {tokens > 0 && calls < limits.maxTurns && (
          <p className="warn">
            The limit of {limits.maxTokens.toLocaleString('en')} tokens per run is used up after {calls === 0 ? 'the first call' : `about ${calls} ${calls === 1 ? 'call' : 'calls'}`}. Raise it below, or let the bot look up some files instead.
          </p>
        )}
      </div>
    </fieldset>
  )
}

function UseSelect({ label, value, onChange }: { label?: string; value: FileUse; onChange: (use: FileUse) => void }) {
  return (
    <select aria-label={label} value={value} onChange={(event) => onChange(FileUse.parse(event.target.value))}>
      {FileUse.options.map((use) => (
        <option key={use} value={use}>
          {FILE_USES[use]}
        </option>
      ))}
    </select>
  )
}
