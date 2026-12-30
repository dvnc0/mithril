import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import type { AuditEvent } from '../shared/events.ts'
import { Timeline } from './Timeline.tsx'

test('an idea in the log can be opened to see all of it', () => {
  const events: AuditEvent[] = [
    { type: 'idea.suggested', ideaId: 'x', botId: 'b', title: 'Allow owls', why: 'Has the data', change: { kind: 'site', hosts: ['owls.dev'] } },
    { type: 'idea.voted', ideaId: 'x', botId: 'b', reason: 'It was blocked' },
  ]
  const html = renderToStaticMarkup(<Timeline records={events.map((event, seq) => ({ seq, runId: 'r', ts: '2026-01-01T00:00:00Z', event }))} live={{ text: '', output: {} }} />)
  expect(html).toMatch(/<details class="entry note"><summary>[^<]*Allow owls<\/summary>/)
  const places = ['</summary>', 'Allow these sites: owls.dev', 'in the bot’s words: Has the data', 'in the bot’s words: It was blocked'].map((text) => html.indexOf(text))
  expect(places).not.toContain(-1)
  expect(places).toEqual(places.toSorted((a, b) => a - b))
})
