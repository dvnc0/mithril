import { expect, test } from 'vitest'
import { BotConfig, defaultBot, modelProblems } from './bot.ts'
import { fromYaml, toYaml } from './document.ts'
import { condenseLimit, type ModelInfo } from './model.ts'
import { addFiles, MAX_ALWAYS, MAX_REFERENCE, referenceTokens, readReference, restoreFiles, shortenFiles, withReference } from './reference.ts'

const bytes = (text: string) => new TextEncoder().encode(text)
const DOCS = '# API\n\nGET /owls: "all" owls\n\ttabbed: yes  \n\n'
const bot = (files: unknown) => ({ ...defaultBot('p'), name: 'Bot', model: { providerId: 'p', modelId: 'm' }, files })
const info = (context: number | null): ModelInfo => ({ id: 'm', inputPrice: null, outputPrice: null, vision: null, tools: null, maxOutput: null, context })

test('only text can be read, and line endings are made the same', () => {
  expect(readReference('a.md', bytes('one\r\ntwo ü'))).toEqual({ name: 'a.md', text: 'one\ntwo ü' })
  expect(() => readReference('a.pdf', new Uint8Array([0x25, 0x50, 0xff, 0xfe]))).toThrow('a.pdf is not a text file')
  expect(() => readReference('a.bin', bytes('a\0b'))).toThrow('not a text file')
  expect(() => readReference('big', new Uint8Array(MAX_REFERENCE * 4 + 1))).toThrow('too large')
})

test('files have their own names, and a limit together', () => {
  const problem = (files: unknown) => BotConfig.safeParse(bot(files)).error?.issues[0]?.message
  expect(problem([{ name: 'a', text: '' }])).toBeUndefined()
  expect(problem([{ name: 'a', text: '' }, { name: 'a', text: 'x' }])).toBe('Two files are called a')
  expect(problem(['a', 'b'].map((name) => ({ name, text: 'x'.repeat(MAX_ALWAYS / 2 + 1) })))).toContain('look some of them up')
  expect(problem([{ name: 'a', use: 'lookup', text: 'x'.repeat(MAX_ALWAYS + 1) }])).toBeUndefined()
  expect(problem(['a', 'b'].map((name) => ({ name, use: 'lookup', text: 'x'.repeat(MAX_REFERENCE / 2 + 1) })))).toContain('1,000,000 characters together')
  for (const name of ['../x', 'a/b', '..', 'ü'.repeat(150)]) expect(problem([{ name, text: '' }]), name).toBeDefined()
  expect(problem([{ name: 'a\nb', text: '' }])).toContain('line breaks')
})

test('a file with a known name takes the place of the old one', () => {
  const [a, b] = [{ name: 'a', use: 'lookup' as const, text: '1' }, { name: 'b', use: 'always' as const, text: '1' }]
  const added = [{ name: 'a', text: '2' }, { name: 'c', text: '3' }]
  expect(addFiles([a, b], added, (known) => known?.use ?? 'always')).toEqual([{ ...a, text: '2' }, b, { name: 'c', use: 'always', text: '3' }])
})

test('texts survive YAML exactly', () => {
  const provider = { id: 'p', name: 'P', baseUrl: 'https://x.test', api: 'chat' as const, hasKey: false }
  const config = BotConfig.parse(bot([{ name: 'api.md', text: DOCS }]))
  const text = toYaml(config, [provider])
  expect(fromYaml(text, [provider]).config).toEqual(config)
  // The same order whether a workflow was just added in the form or read from YAML.
  const workflow = { steps: [], edges: [] }
  expect(toYaml({ ...config, workflow }, [provider])).toBe(toYaml(BotConfig.parse({ ...config, workflow }), [provider]))
})

test('the agent gets its files after its instructions, and nothing extra without any', () => {
  expect(withReference('Be brief', [])).toBe('Be brief')
  const text = withReference('Be brief', [{ name: 'api.md', use: 'always', text: DOCS }])
  expect(text.startsWith('Be brief\n\n# Reference files')).toBe(true)
  expect(text).toContain('<file name="api.md">\n# API\n')
})

test('shortened files are filled in again, and unknown ones are refused', () => {
  const before = { files: [{ name: 'a', use: 'lookup' as const, text: DOCS }] }
  const short = shortenFiles(before)
  expect(JSON.stringify(short)).not.toContain('owls')
  const added = { name: 'b', use: 'always' as const, text: 'new' }
  expect(restoreFiles({ files: [...short.files, added] }, before).files).toEqual([...before.files, added])
  // How a file is used can change while its text stays.
  expect(restoreFiles({ files: short.files.map((file) => ({ ...file, use: 'always' as const })) }, before).files).toEqual([{ ...before.files[0], use: 'always' }])
  expect(() => restoreFiles(short, null)).toThrow('no reference file called a')
})

test('files may fill half of what a model reads, and do not make it sum up sooner', () => {
  const config = BotConfig.parse(bot([{ name: 'a', text: 'x'.repeat(40_000) }]))
  expect(modelProblems(config, () => info(19_000))[0]).toContain('too long for m')
  expect(modelProblems(config, () => info(20_000))).toEqual([])
  expect(modelProblems(config, () => info(null))).toEqual([])
  expect(condenseLimit(info(null), 10_000)).toBe(60_000)
  expect(condenseLimit(info(20_000), 10_000)).toBe(12_000)
})

test('files to look up are only listed, cost nothing in each call, and need the shell', () => {
  const files = [{ name: 'my api.md', use: 'lookup' as const, text: DOCS }]
  const text = withReference('Be brief', files)
  expect(text).toContain('"/reference/my api.md": 6 lines')
  expect(text).not.toContain('owls')
  expect(referenceTokens(files)).toBe(0)
  expect(BotConfig.safeParse(bot(files)).success).toBe(true)
  const blocked = { ...bot(files), policy: { ...defaultBot().policy, shell: 'deny' } }
  expect(BotConfig.safeParse(blocked).error?.issues[0]?.message).toContain('needs shell commands')
})
