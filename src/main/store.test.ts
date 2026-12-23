import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { defaultBot } from '../shared/bot.ts'
import { Store } from './store.ts'

let dir: string
let path: string
let store: Store

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mithril-store-'))
  path = join(dir, 'test.db')
  store = new Store(path)
  for (const modelId of ['one', 'two', 'three']) store.append('run', { type: 'model.call', modelId, reason: null })
})
afterEach(() => {
  store.close()
  rmSync(dir, { recursive: true })
})

function tamper(sql: string) {
  const db = new DatabaseSync(path)
  db.exec(`DROP TRIGGER audit_no_update; DROP TRIGGER audit_no_delete; ${sql}`)
  db.close()
}

test('an untouched log verifies, including after reopening', () => {
  store.close()
  store = new Store(path)
  store.append(null, { type: 'model.call', modelId: 'four', reason: null })
  expect(store.verify()).toEqual({ ok: true, count: 4 })
})

test.each([
  ['an edited event', `UPDATE audit SET event = replace(event, 'two', 'xxx') WHERE seq = 2`, 2],
  ['a changed timestamp', `UPDATE audit SET ts = '2020' WHERE seq = 3`, 3],
  ['an event moved to another run', `UPDATE audit SET run_id = 'other' WHERE seq = 1`, 1],
  ['a deleted event', 'DELETE FROM audit WHERE seq = 2', 2],
  ['a truncated log', 'DELETE FROM audit WHERE seq = 3', 3],
])('detects %s', (_name, sql, seq) => {
  tamper(sql)
  expect(store.verify()).toMatchObject({ ok: false, seq })
})

test('the database refuses ordinary edits to the log', () => {
  const db = new DatabaseSync(path)
  expect(() => db.exec('DELETE FROM audit')).toThrow(/append-only/)
  expect(() => db.exec(`UPDATE audit SET ts = 'x'`)).toThrow(/append-only/)
  db.close()
})

test('bot changes are saved and audited together', () => {
  const bot = store.saveBot(undefined, { ...defaultBot('p'), name: 'A', model: { providerId: 'p', modelId: 'm' } })
  store.saveBot(bot.id, { ...bot.config, name: 'B' })
  expect(store.listBots().map(({ config }) => config.name)).toEqual(['B'])
  expect(store.verify()).toEqual({ ok: true, count: 5 })
  expect(() => store.saveBot('missing', bot.config)).toThrow(/no longer exists/)
})
