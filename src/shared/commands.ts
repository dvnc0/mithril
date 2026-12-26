import { z } from 'zod'

const Rule = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .transform((rule) => rule.replace(/\s+/g, ' '))

/**
 * Which shell commands a bot may run. A rule covers a command and anything after it, so `git push`
 * covers `git push origin main`. `*` stands for any text, so `*.env` covers every use of a .env file.
 */
export const CommandRules = z.strictObject({
  /** When not empty, nothing else may run. */
  only: z.array(Rule).max(200).default([]),
  /** Wins over `only`. */
  never: z.array(Rule).max(200).default([]),
})
export type CommandRules = z.infer<typeof CommandRules>
export const NO_COMMAND_RULES: CommandRules = { only: [], never: [] }

/** A command that needs no approval. Unlike the rules above, it does not cover what follows it. */
export const StandingCommand = Rule

/** The parts of a command line as they are compared with standing commands, or null if bash might read it differently. */
function wholeCommands(text: string): string[] | null {
  const { commands, certain } = readCommands(text)
  // A command made from the output of another would put two together that the user only saw apart.
  if (!certain || /\$\(|[<>]\(/.test(text) || commands.length === 0 || commands.some(({ words, usesFile }) => words.length === 0 || usesFile)) return null
  return commands.map(({ raw }) => raw.trim())
}

/** Whether the user has allowed every part of a command line for good. */
export const isStanding = (standing: string[], text: string): boolean =>
  standing.length > 0 && (wholeCommands(text)?.every((line) => standing.some((rule) => wildcard(rule, line))) ?? false)

/** The standing commands that would cover exactly this line, or null if there are none. */
export function commandsToAllow(text: string): string[] | null {
  const lines = z.array(StandingCommand).safeParse(wholeCommands(text)).data ?? []
  // A star in the command would stand for any text once it is a rule.
  return isStanding(lines, text) && !lines.some((line) => line.includes('*')) ? [...new Set(lines)] : null
}

type Command = {
  words: string[]
  targets: string[]
  /** As written, quotes included, but without redirections. */
  raw: string
  /** Whether a redirection reads or writes something other than /dev/null. */
  usesFile: boolean
}
const newCommand = (): Command => ({ words: [], targets: [], raw: '', usesFile: false })
type Reading = {
  commands: Command[]
  /** False when bash might read the text differently, so it cannot be compared with `only`. */
  certain: boolean
}

/** Why a command line may not run, or null if it may. */
export function commandProblem(rules: CommandRules, text: string): string | null {
  if (rules.only.length === 0 && rules.never.length === 0) return null
  const banned = findBanned(rules.never, text)
  if (banned) return `The user has blocked commands matching “${banned}” for this bot. Do not look for a way around it.`
  if (rules.only.length === 0) return null
  const { commands, certain } = readCommands(text)
  const allowed = `This bot may only run these commands: ${rules.only.join(', ')}.`
  if (!certain) return `${allowed} This command line is too complex to check. Use plain commands, without here-documents, backticks or special expansions.`
  const other = commands.find(({ words }) => words.length === 0 || !rules.only.some((rule) => matches(rule, words.join(' '))))
  if (!other && commands.length > 0) return null
  return `${allowed} “${(other?.words[0] ?? text).slice(0, 100)}” is not one of them. Every part of a command line is checked.`
}

/** Why a file may not be handed out by other means than a command. It counts as `cat` of that file. */
export function readProblem({ never }: CommandRules, path: string): string | null {
  const banned = never.find((rule) => matches(rule, `cat ${path}`))
  return banned ? `The user has blocked commands matching “${banned}” for this bot, which covers reading ${path}.` : null
}

/** Whole-text match, or a match followed by a space and more. Linear time, since bots choose the text. */
function matches(rule: string, text: string): boolean {
  return wildcard(rule, text) || wildcard(`${rule} *`, text)
}

function wildcard(pattern: string, text: string): boolean {
  const parts = pattern.split('*')
  const first = parts[0] ?? ''
  if (parts.length === 1) return pattern === text
  const last = parts.at(-1) ?? ''
  if (!text.startsWith(first) || !text.endsWith(last) || text.length < first.length + last.length) return false
  const end = text.length - last.length
  let at = first.length
  for (const part of parts.slice(1, -1)) {
    const found = text.indexOf(part, at)
    if (found < 0 || found + part.length > end) return false
    at = found + part.length
  }
  return true
}

const MAX_DEPTH = 5
const MAX_NESTING = 50
const PREFIX = /^(\w+\+?=.*|if|then|elif|else|do|while|until|!|\{|time)$/s
const WRAPPERS = new Set(['sudo', 'env', 'nohup', 'exec', 'command', 'builtin', 'xargs', 'timeout', 'nice', 'setsid', 'stdbuf', 'busybox'])
const WRAPPER_ARGUMENT = /^(-.*|\d+[smhd]?|\{\}|\w+=.*)$/s
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'eval'])
const baseName = (program: string) => program.split('/').at(-1) ?? program

function findBanned(never: string[], text: string, depth = 0): string | undefined {
  if (never.length === 0 || depth > MAX_DEPTH) return undefined
  const { commands, certain } = readCommands(text)
  const pieces = certain ? [] : text.split(/[\n;|&(){}<>`'"]+/).map((piece) => ({ ...newCommand(), words: piece.split(/\s+/).filter(Boolean) }))
  for (const { words, targets } of [...commands, ...pieces]) {
    for (const form of formsOf(words)) {
      const lines = [form, ...targets.map((target) => [...form, target])].map((line) => line.join(' '))
      const banned = never.find((rule) => lines.some((line) => matches(rule, line)))
      if (banned) return banned
      if (!SHELLS.has(form[0] ?? '')) continue
      for (const script of [...form.slice(1), form.slice(1).join(' ')]) {
        const inside = findBanned(never, script, depth + 1)
        if (inside) return inside
      }
    }
  }
  return undefined
}

/** A command as written, and without what can stand in front of it: `sudo /bin/rm x` is also `rm x`. */
function formsOf(words: string[]): string[][] {
  const forms: string[][] = []
  let rest = words
  while (rest.length > 0) {
    const [program = ''] = rest
    forms.push(rest)
    if (program.includes('/')) forms.push([baseName(program), ...rest.slice(1)])
    const isWrapper = WRAPPERS.has(baseName(program))
    if (!isWrapper && !PREFIX.test(program)) break
    rest = rest.slice(1)
    while (isWrapper && WRAPPER_ARGUMENT.test(rest[0] ?? '')) rest = rest.slice(1)
  }
  const inFind = words.findIndex((word) => /^-(exec|execdir|ok|okdir)$/.test(word))
  if (inFind >= 0) forms.push(...formsOf(words.slice(inFind + 1)))
  return forms.length > 0 ? forms : [[]]
}

/**
 * Splits a line of bash into its commands, including those inside `$(…)`. This is not a full parser:
 * whatever it could misread makes the result uncertain.
 */
function readCommands(text: string): Reading {
  const commands: Command[] = []
  let certain = true
  let at = 0
  let nesting = 0

  const expansion = (): string | null => {
    if (text.startsWith('$((', at) || text.startsWith('$[', at)) certain = false
    if (text.startsWith('$(', at)) {
      at += 2
      list(')')
      return '$()'
    }
    if (text.startsWith('${', at)) {
      const plain = /^\$\{[#!]?\w+(\[[\w@*]+\])?\}/.exec(text.slice(at, at + 300))?.[0]
      if (!plain) certain = false
      at += plain?.length ?? 2
      return plain ?? '${'
    }
    return null
  }

  const doubleQuoted = (): string => {
    let value = ''
    at += 1
    while (at < text.length) {
      const char = text[at] ?? ''
      if (char === '"') {
        at += 1
        return value
      }
      if (char === '\\') {
        const next = text[at + 1] ?? ''
        value += next === '\n' ? '' : '$`"\\'.includes(next) ? next : char + next
        at += 2
        continue
      }
      if (char === '`') certain = false
      const expanded = expansion()
      if (expanded === null) at += 1
      value += expanded ?? char
    }
    certain = false
    return value
  }

  const list = (closer: ')' | null): void => {
    if (++nesting > MAX_NESTING) {
      certain = false
      at = text.length
    }
    let command = newCommand()
    let word: string | null = null
    let isTarget = false
    let operator = ''
    /** Where the text starts that is not in `raw` yet. */
    let unsaved: number | null = null
    const saveRaw = () => {
      if (unsaved !== null) command.raw += text.slice(unsaved, at)
      unsaved = null
    }
    const endWord = () => {
      if (word === null) return
      const isStream = /^[<>]&$/.test(operator) && /^\d$/.test(word)
      if (isTarget && word !== '/dev/null' && !isStream) command.usesFile = true
      ;(isTarget ? command.targets : command.words).push(word)
      word = null
      isTarget = false
    }
    const endCommand = () => {
      endWord()
      saveRaw()
      isTarget = false
      if (command.words.length + command.targets.length > 0) commands.push(command)
      command = newCommand()
    }
    while (at < text.length) {
      const char = text[at] ?? ''
      const next = text[at + 1] ?? ''
      saveRaw()
      if (!isTarget) unsaved = at
      if (char === closer) {
        unsaved = null
        at += 1
        nesting -= 1
        return endCommand()
      }
      if (char === '\\') {
        if (next !== '\n') word = (word ?? '') + next
        at += 2
      } else if (char === "'" || (char === '$' && next === "'")) {
        // Inside $'…' a backslash can hide a quote.
        if (char === '$') certain = false
        const start = at + (char === '$' ? 2 : 1)
        const end = text.indexOf("'", start)
        if (end < 0) certain = false
        word = (word ?? '') + text.slice(start, end < 0 ? undefined : end)
        at = end < 0 ? text.length : end + 1
      } else if (char === '"') {
        word = (word ?? '') + doubleQuoted()
      } else if (char === '#' && word === null) {
        const end = text.indexOf('\n', at)
        unsaved = null
        at = end < 0 ? text.length : end
      } else if (char === ' ' || char === '\t') {
        endWord()
        at += 1
      } else if (char === '<' || char === '>' || (char === '&' && next === '>')) {
        if (next === '(' && char !== '&') {
          at += 2
          list(')')
          word = `${word ?? ''}<()`
          continue
        }
        // The number in `2>` belongs to the redirection.
        if (word !== null && /^\d+$/.test(word)) {
          command.raw = command.raw.slice(0, -word.length)
          word = null
        }
        endWord()
        unsaved = null
        operator = /^(<<<|<<-?|<>|<&|<|&>>|&>|>>|>\||>&|>)/.exec(text.slice(at, at + 3))?.[0] ?? char
        if (operator === '<<' || operator === '<<-') certain = false
        at += operator.length
        isTarget = true
      } else if (char === '(') {
        if (next === '(') certain = false
        endCommand()
        at += 1
        list(')')
      } else if (';|&\n)'.includes(char)) {
        endCommand()
        at += 1
      } else {
        if (char === '`') certain = false
        const expanded = expansion()
        if (expanded === null) at += 1
        word = (word ?? '') + (expanded ?? char)
      }
    }
    if (closer) certain = false
    endCommand()
  }

  list(null)
  return { commands, certain }
}
