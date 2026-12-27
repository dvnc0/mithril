import { z } from 'zod'

/** Characters, for the files that every model call sends. */
export const MAX_ALWAYS = 200_000
/** Characters, for all files of a bot together. They are part of its settings, which have to stay easy to handle. */
export const MAX_REFERENCE = 1_000_000
/** Where a bot finds the files to look things up in. It cannot change them. */
export const REFERENCE_FOLDER = '/reference'
const MAX_FILES = 50
/** Stands for a text that is too long to repeat, where a bot is shown to an assistant that may change it. */
const KEPT = '(unchanged)'

export const FileUse = z.enum(['always', 'lookup'])
export type FileUse = z.infer<typeof FileUse>
export const FILE_USES: Record<FileUse, string> = { always: 'Always included', lookup: 'Looked up when needed' }

/** Something for the bot to know, such as the documentation of an API. Part of the bot, unlike other files on its computer. */
export const ReferenceFile = z.strictObject({
  name: z.string().trim().min(1, 'Give the file a name').max(200).regex(/^[^\p{Cc}/]*$/u, 'File names cannot have slashes or line breaks')
    .refine((name) => name !== '.' && name !== '..' && new TextEncoder().encode(name).length <= 255, 'That file name does not work'),
  /** Whether every model call includes it, or the bot finds it on its computer. */
  use: FileUse.default('always'),
  text: z.string().max(MAX_REFERENCE),
})
export type ReferenceFile = z.infer<typeof ReferenceFile>
export const ReferenceFiles = z.array(ReferenceFile).max(MAX_FILES)

export function referenceProblem(files: ReferenceFile[]): string | null {
  const names = files.map(({ name }) => name)
  const twice = names.find((name, index) => names.indexOf(name) !== index)
  if (twice !== undefined) return `Two files are called ${twice}`
  const [always, all] = [sizeOf(files.filter(({ use }) => use === 'always')), sizeOf(files)]
  if (all > MAX_REFERENCE) return `Reference files can have ${MAX_REFERENCE.toLocaleString('en')} characters together, and these have ${all.toLocaleString('en')}. Keep only the parts the bot needs`
  return always > MAX_ALWAYS ? `Files that are always included can have ${MAX_ALWAYS.toLocaleString('en')} characters together, and these have ${always.toLocaleString('en')}. Let the bot look some of them up when needed instead` : null
}

const sizeOf = (files: ReferenceFile[]) => files.reduce((sum, { text }) => sum + text.length, 0)

/** A rough count, since every model counts differently. */
export const tokensOf = (text: string): number => Math.ceil(text.length / 4)
/** What the files add to every model call. */
export const referenceTokens = (files: ReferenceFile[]): number => Math.ceil(sizeOf(files.filter(({ use }) => use === 'always')) / 4)

type NewFile = Omit<ReferenceFile, 'use'>

/** Adds files, in place of any with the same name. `useOf` gets the file that is replaced, if there is one. */
export const addFiles = (files: ReferenceFile[], added: NewFile[], useOf: (known: ReferenceFile | undefined) => FileUse): ReferenceFile[] => {
  const place = (file: NewFile, known?: ReferenceFile): ReferenceFile => ({ name: file.name, use: useOf(known), text: file.text })
  return [
    ...files.map((file) => {
      const next = added.find(({ name }) => name === file.name)
      return next ? place(next, file) : file
    }),
    ...added.filter(({ name }) => !files.some((file) => file.name === name)).map((file) => place(file)),
  ]
}

/** Throws a message for the user if the file is not text. */
export function readReference(name: string, data: Uint8Array): NewFile {
  checkSize(name, data.length)
  const text = decode(data)
  if (text === null || text.includes('\0')) throw new Error(`${name} is not a text file. Convert it to text or Markdown first`)
  return { name, text: text.replaceAll('\r\n', '\n') }
}

/** No character takes more than four bytes, so a larger file cannot fit. */
export function checkSize(name: string, bytes: number): void {
  if (bytes > MAX_REFERENCE * 4) throw new Error(`${name} is too large. Reference files can have ${MAX_REFERENCE.toLocaleString('en')} characters together`)
}

function decode(data: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data)
  } catch {
    return null
  }
}

/** What an agent is told in every call: its instructions, the files that are always included, and where to find the others. */
export function withReference(instructions: string, files: ReferenceFile[]): string {
  if (files.length === 0) return instructions
  const always = files.filter(({ use }) => use === 'always').map(({ name, text }) => `<file name=${JSON.stringify(name)}>\n${text.trimEnd()}\n</file>`)
  const lookup = files.filter(({ use }) => use === 'lookup').map(({ name, text }) => `- ${JSON.stringify(`${REFERENCE_FOLDER}/${name}`)}: ${text.split('\n').length} lines, about ${tokensOf(text)} tokens`)
  return [
    instructions.trim(),
    ...(always.length > 0 ? ['# Reference files\nThe user gave you these files to look things up in. You already have all of their text here; they are not on your computer.', ...always] : []),
    ...(lookup.length > 0
      ? [`# Files to look things up in\nThe user also gave you the files below. They are on your computer, and you cannot change them. When the task touches on what they cover, look it up there instead of guessing. Find the right place first, for example with grep -n, and then read only that part: what you read stays in the conversation, so do not print a long file whole.\n${lookup.join('\n')}`]
      : []),
  ].filter(Boolean).join('\n\n')
}

type HasFiles = { files: ReferenceFile[] }

/** Leaves out the texts, for an assistant that would otherwise have to write them all again. */
export const shortenFiles = <T extends HasFiles>(config: T): T => ({ ...config, files: config.files.map((file) => ({ ...file, text: KEPT })) })

/** Puts back the texts that `shortenFiles` left out. Throws if there is nothing to put back. */
export function restoreFiles<T extends HasFiles>(config: T, before: HasFiles | null): T {
  return {
    ...config,
    files: config.files.map((file) => {
      if (file.text.trim() !== KEPT) return file
      const known = before?.files.find(({ name }) => name === file.name)
      if (!known) throw new Error(`There is no reference file called ${file.name} to keep unchanged`)
      return { ...file, text: known.text }
    }),
  }
}
