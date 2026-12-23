#!/usr/bin/env node
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stringify } from 'yaml'
import { errorMessage } from '../shared/errors.ts'
import { describeOperation, findOperation, overview, readArguments } from './arguments.ts'
import { createClient } from './client.ts'
import { serveMcp } from './mcp.ts'
import { Picture } from './operations.ts'

async function main(words: string[]): Promise<void> {
  const print = (text: string) => void process.stdout.write(text.endsWith('\n') ? text : `${text}\n`)
  const [first] = words
  if (first === 'mcp') return serveMcp(createClient('mcp'))
  const wantsHelp = first === 'help' || words.at(-1) === '--help'
  const found = findOperation(words.filter((word, index) => !(index === 0 && word === 'help')))
  if (!found) {
    if (first === undefined || wantsHelp) return print(overview())
    throw new Error(`There is no command “${words.slice(0, 2).join(' ')}”. See: mithril help`)
  }
  const { operation } = found
  if (wantsHelp) return print(describeOperation(operation))
  // After `--`, words are values even if they look like options.
  const end = found.rest.indexOf('--')
  const isOption = (index: number) => end < 0 || index < end
  const asJson = found.rest.some((word, index) => word === '--json' && isOption(index))
  const confirmed = found.rest.some((word, index) => word === '--yes' && isOption(index))
  const input = readArguments(operation, found.rest.filter((word, index) => !(isOption(index) && (word === '--json' || word === '--yes'))))
  if (operation.kind === 'destroy' && !confirmed) throw new Error(`${operation.about} This cannot be undone. Add --yes to go ahead.`)
  const result = await operation.run(createClient('cli'), input)
  if (result instanceof Picture) {
    const path = join(mkdtempSync(join(tmpdir(), 'mithril-')), 'screen.jpg')
    writeFileSync(path, result.jpeg, { mode: 0o600 })
    return print(asJson ? JSON.stringify({ text: result.text, path }) : path)
  }
  print(asJson ? JSON.stringify(result, null, 2) : typeof result === 'string' ? result : stringify(result, { lineWidth: 0 }))
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(errorMessage(error))
  process.exitCode = 1
})
