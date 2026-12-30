import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import { BotConfig, defaultBot } from '../shared/bot.ts'
import { IdeaChange, type IdeaStatus } from '../shared/ideas.ts'
import type { Provider } from '../shared/provider.ts'
import { ImprovementsTab, type IdeaDrafts } from './ImprovementsTab.tsx'

const PROVIDERS: Provider[] = [{ id: 'p', name: 'Mock', baseUrl: 'https://x.test', api: 'chat', hasKey: false }]
const config = BotConfig.parse({ ...defaultBot('p'), name: 'Bot', model: { providerId: 'p', modelId: 'm' }, instructions: 'Be brief.', network: { allow: ['known.dev'] } })

type Listed = { title: string; status?: IdeaStatus; votes?: number; change: object; why?: string }
const show = (ideas: Listed[], { dirty = false, drafts = {} }: { dirty?: boolean; drafts?: IdeaDrafts } = {}) =>
  renderToStaticMarkup(
    <ImprovementsTab
      loaded={{
        config, seen: 1,
        ideas: ideas.map(({ status = 'proposed', votes = 2, why = 'It helps', change, title }, index) => ({
          id: `i${index}`, botId: 'b', title, why, change: IdeaChange.parse(change), status, votes, createdAt: '2026-01-01T00:00:00Z', denyReason: status === 'denied' ? 'Too broad' : null,
          decidedAt: null, decidedBy: null, version: null, votesFrom: [{ runId: 'r', reason: 'It was blocked', createdAt: '2026-01-01T00:00:00Z' }],
        })),
      }}
      loadError={null} providers={PROVIDERS} dirty={dirty} wanted={null} onShown={() => {}} drafts={drafts} onDrafts={() => {}} onReload={async () => {}} onOpenSettings={() => {}}
    />,
  )
/** The start tag of the button with this name. */
const button = (html: string, name: string) => html.match(new RegExp(`<button[^>]*aria-label="${name}"[^>]*>`))?.[0]
const site = (host: string) => ({ kind: 'site', hosts: [host] })

test('a card says what access a change adds', () => {
  const html = show([{ title: 'Owls', change: site('owls.dev') }, { title: 'Tools', change: { kind: 'software', apt: ['jq'] } }, { title: 'Tables', change: { kind: 'instructions', text: 'Use tables.' } }])
  expect(html).toContain('<li>May reach new sites: owls.dev</li>')
  expect(html).toContain('<li>Installs new software: jq</li>')
  expect(html.match(/Accepting gives the bot more than it has now/g)).toHaveLength(2)
  for (const name of ['Owls', 'Tools', 'Tables']) {
    expect(button(html, `Accept: ${name}`)).not.toContain('disabled')
    expect(button(html, `Deny: ${name}`)).not.toContain('disabled')
  }
})

test('unsaved changes are in the way of every change but a note', () => {
  const html = show([{ title: 'Owls', change: site('owls.dev') }, { title: 'Token', change: { kind: 'note', text: 'Add a token' } }], { dirty: true })
  expect(button(html, 'Accept: Owls')).toContain('disabled')
  expect(button(html, 'Deny: Owls')).not.toContain('disabled')
  expect(html.match(/Save or discard your changes/g)).toHaveLength(1)
  expect(button(html, 'Mark as done: Token')).not.toContain('disabled')
  expect(button(html, 'Open Settings for Token')).toBeDefined()
  expect(html).not.toContain('Only the user can act on a note')
})

test('a change that no longer fits says why and can only be denied, and one the bot has already can be accepted', () => {
  const html = show([{ title: 'Swap', change: { kind: 'instructions', replace: 'Be kind.', text: 'Be quick.' } }, { title: 'Known', change: site('known.dev') }])
  expect(html).toContain('The passage to replace is not in the current instructions')
  expect(html).toContain('to add text instead. You can deny it, and the bot reads your reason.')
  expect(button(html, 'Accept: Swap')).toContain('disabled')
  expect(button(html, 'Deny: Swap')).not.toContain('disabled')
  expect(html).toContain('The bot may already reach these sites, so accepting this saves nothing.')
  expect(button(html, 'Accept: Known')).not.toContain('disabled')
})

test('the preview shows the user’s own text, and says when it cannot be used', () => {
  const idea = { title: 'Tables', change: { kind: 'instructions', text: 'Use tables.' } }
  const edited = show([idea], { drafts: { i0: { text: 'Use lists.', reason: 'Too long' } } })
  expect(edited).toContain('In the instructions, add:\nUse lists.')
  expect(edited).not.toContain('Use tables.')
  expect(edited).toContain('The change with your text')
  expect(edited).toContain('value="Too long"')
  const blank = show([idea], { drafts: { i0: { text: ' ' } } })
  expect(blank).toContain('Give the text to add')
  // What it shows is the bot’s own.
  expect(blank).toContain('In the instructions, add:\nUse tables.')
  expect(blank).not.toContain('with your text')
  expect(button(blank, 'Accept: Tables')).toContain('disabled')
})

test('proposed ideas come first, then those collecting votes, then decided ones', () => {
  const html = show([
    { title: 'No', status: 'denied', change: site('no.dev') }, { title: 'Yes', status: 'accepted', change: site('yes.dev') },
    { title: 'Later', status: 'collecting', change: site('later.dev') }, { title: 'Now', change: site('now.dev') },
  ])
  const places = ['Accept: Now', '2 of 5 votes', 'Accept: Later', 'Decided (2)', 'Reopen: No'].map((text) => html.indexOf(text))
  expect(places).not.toContain(-1)
  expect(places).toEqual(places.toSorted((a, b) => a - b))
  expect(html).toContain('Your reason: Too broad')
  expect(button(html, 'Reopen: Yes')).toBeUndefined()
})

test('what a bot wrote stays text, and two ideas with one title have buttons of their own', () => {
  const html = show([
    { title: 'Same', why: '<img src=x>', change: { kind: 'instructions', text: 'See [docs](https://evil.dev) <b>now</b>' } },
    { title: 'Same', change: site('b.dev') },
  ])
  expect(html).toContain('&lt;img src=x&gt;')
  expect(html).toContain('See [docs](https://evil.dev) &lt;b&gt;now&lt;/b&gt;')
  expect(html).not.toMatch(/<img|<b>/)
  expect(button(html, 'Accept: Same \\(i0\\)')).toBeDefined()
  expect(button(html, 'Accept: Same \\(i1\\)')).toBeDefined()
})
