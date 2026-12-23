import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { BotConfig, type Bot } from '../shared/bot.ts'
import { AuditEvent, RunStatus, type AuditRecord, type Memory, type Run, type VerifyResult } from '../shared/events.ts'
import { ApprovalStatus, ApprovalSubject, type Approval } from '../shared/policy.ts'
import { McpAuth, McpTool, type McpServer } from '../shared/mcp.ts'
import { ModelInfo, type ModelRef } from '../shared/model.ts'
import type { Provider } from '../shared/provider.ts'
import type { Secret } from '../shared/secret.ts'

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS bots (id TEXT PRIMARY KEY, config TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS providers (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, base_url TEXT NOT NULL, api TEXT NOT NULL, key_enc BLOB
  ) STRICT;
  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, bot_name TEXT NOT NULL, task TEXT NOT NULL,
    status TEXT NOT NULL, reason TEXT, started_at TEXT NOT NULL, finished_at TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS secrets (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, hosts TEXT NOT NULL, value_enc BLOB NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL, subject TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS approvals_run ON approvals (run_id);
  CREATE TABLE IF NOT EXISTS paused_runs (run_id TEXT PRIMARY KEY, state TEXT NOT NULL, active_ms INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS mcp_servers (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, url TEXT NOT NULL, auth TEXT NOT NULL, secret_enc BLOB, sign_in_enc BLOB,
    signed_in INTEGER NOT NULL DEFAULT 0, tools TEXT NOT NULL DEFAULT '[]'
  ) STRICT;
  CREATE TABLE IF NOT EXISTS memories (
    bot_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (bot_id, key)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS models (
    provider_id TEXT NOT NULL, model_id TEXT NOT NULL, info TEXT NOT NULL, PRIMARY KEY (provider_id, model_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS prices (
    provider_id TEXT NOT NULL, model_id TEXT NOT NULL, input REAL NOT NULL, output REAL NOT NULL, PRIMARY KEY (provider_id, model_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS audit (
    seq INTEGER PRIMARY KEY, run_id TEXT, ts TEXT NOT NULL, event TEXT NOT NULL, hash TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS audit_run ON audit (run_id, seq);
  CREATE TABLE IF NOT EXISTS audit_head (
    id INTEGER PRIMARY KEY CHECK (id = 1), seq INTEGER NOT NULL, hash TEXT NOT NULL
  ) STRICT;
  INSERT OR IGNORE INTO audit_head VALUES (1, 0, '');
  CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit
    BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit
    BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
`

const MAX_MEMORIES = 500

type Row = Record<string, unknown>
type StoredProvider = Omit<Provider, 'id' | 'hasKey'> & { keyEnc: Uint8Array | null }

export class Store {
  private readonly db: DatabaseSync

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;')
    this.db.exec(SCHEMA)
    this.addColumn('runs', 'parent_run_id')
    this.addColumn('approvals', 'answer')
  }

  /** For databases made before the column existed. */
  private addColumn(table: 'runs' | 'approvals', column: string): void {
    const columns = this.db.prepare('SELECT name FROM pragma_table_info(?)').all(table)
    if (!columns.some(({ name }) => name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`)
  }

  close(): void {
    this.db.close()
  }

  transaction<T>(work: () => T): T {
    if (this.db.isTransaction) return work()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  listBots(): Bot[] {
    return this.db.prepare('SELECT * FROM bots ORDER BY rowid').all().map(toBot)
  }

  getBot(id: string): Bot | null {
    const row = this.db.prepare('SELECT * FROM bots WHERE id = ?').get(id)
    return row ? toBot(row) : null
  }

  saveBot(id: string | undefined, config: BotConfig): Bot {
    const before = id === undefined ? null : this.getBot(id)
    if (id !== undefined && !before) throw new Error('That bot no longer exists')
    const bot: Bot = { id: id ?? shortId(), config, updatedAt: new Date().toISOString() }
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO bots VALUES (?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET config = excluded.config, updated_at = excluded.updated_at`,
        )
        .run(bot.id, JSON.stringify(config), bot.updatedAt)
      this.append(null, change('bot', bot.id, id ? 'updated' : 'created', config))
      if (before && before.config.name !== config.name) this.renameHandoffs(before.config.name, config.name)
    })
    return bot
  }

  /** Handoffs refer to bots by name, so they follow a renamed bot. */
  private renameHandoffs(from: string, to: string): void {
    for (const { id, config } of this.listBots()) {
      const { workflow } = config
      if (!workflow?.steps.some((step) => step.type === 'handoff' && step.bot === from)) continue
      const steps = workflow.steps.map((step) => (step.type === 'handoff' && step.bot === from ? { ...step, bot: to } : step))
      this.saveBot(id, { ...config, workflow: { ...workflow, steps } })
    }
  }

  deleteBot(id: string): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM bots WHERE id = ?').run(id)
      this.db.prepare('DELETE FROM memories WHERE bot_id = ?').run(id)
      this.append(null, change('bot', id, 'deleted', null))
    })
  }

  listProviders(): Provider[] {
    return this.db.prepare('SELECT * FROM providers ORDER BY rowid').all().map(toProvider)
  }

  getProvider(id: string): (Provider & { keyEnc: Uint8Array | null }) | null {
    const row = this.db.prepare('SELECT * FROM providers WHERE id = ?').get(id)
    if (!row) return null
    return { ...toProvider(row), keyEnc: row['key_enc'] instanceof Uint8Array ? row['key_enc'] : null }
  }

  saveProvider(id: string | undefined, provider: StoredProvider): Provider {
    if (id !== undefined && !this.getProvider(id)) throw new Error('That provider no longer exists')
    const providerId = id ?? shortId()
    const { name, baseUrl, api, keyEnc } = provider
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO providers VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET name = excluded.name, base_url = excluded.base_url,
             api = excluded.api, key_enc = excluded.key_enc`,
        )
        .run(providerId, name, baseUrl, api, keyEnc)
      const detail = { name, baseUrl, api, hasKey: keyEnc !== null }
      this.append(null, change('provider', providerId, id ? 'updated' : 'created', detail))
    })
    return { id: providerId, name, baseUrl, api, hasKey: keyEnc !== null }
  }

  deleteProvider(id: string): void {
    this.transaction(() => {
      for (const table of ['models', 'prices']) this.db.prepare(`DELETE FROM ${table} WHERE provider_id = ?`).run(id)
      this.db.prepare('DELETE FROM providers WHERE id = ?').run(id)
      this.append(null, change('provider', id, 'deleted', null))
    })
  }

  listSecrets(): Secret[] {
    return this.db.prepare('SELECT * FROM secrets ORDER BY name').all().map(toSecret)
  }

  getSecret(by: { id: string } | { name: string }): (Secret & { valueEnc: Uint8Array }) | null {
    const row =
      'id' in by
        ? this.db.prepare('SELECT * FROM secrets WHERE id = ?').get(by.id)
        : this.db.prepare('SELECT * FROM secrets WHERE name = ?').get(by.name)
    if (!row || !(row['value_enc'] instanceof Uint8Array)) return null
    return { ...toSecret(row), valueEnc: row['value_enc'] }
  }

  saveSecret(id: string | undefined, secret: { name: string; hosts: string[]; valueEnc: Uint8Array }): Secret {
    const { name, hosts, valueEnc } = secret
    const secretId = id ?? shortId()
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO secrets VALUES (?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET hosts = excluded.hosts, value_enc = excluded.value_enc`,
        )
        .run(secretId, name, JSON.stringify(hosts), valueEnc)
      this.append(null, change('secret', secretId, id ? 'updated' : 'created', { name, hosts }))
    })
    return { id: secretId, name, hosts }
  }

  deleteSecret(id: string): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM secrets WHERE id = ?').run(id)
      this.append(null, change('secret', id, 'deleted', null))
    })
  }

  createApproval(runId: string, subject: ApprovalSubject): Approval {
    const approval: Approval = { id: shortId(), runId, subject, status: 'pending', answer: null, createdAt: new Date().toISOString() }
    this.db
      .prepare('INSERT INTO approvals (id, run_id, subject, status, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(approval.id, runId, JSON.stringify(subject), approval.status, approval.createdAt)
    return approval
  }

  getApproval(id: string): Approval | null {
    const row = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id)
    return row ? toApproval(row) : null
  }

  setApprovalStatus(id: string, status: ApprovalStatus): void {
    this.db.prepare('UPDATE approvals SET status = ? WHERE id = ?').run(status, id)
  }

  setApprovalAnswer(id: string, answer: string): void {
    this.db.prepare('UPDATE approvals SET answer = ? WHERE id = ?').run(answer, id)
  }

  listMcpServers(): McpServer[] {
    return this.db.prepare('SELECT * FROM mcp_servers ORDER BY name').all().map((row) => ({
      id: String(row['id']),
      name: String(row['name']),
      url: String(row['url']),
      auth: McpAuth.parse(JSON.parse(String(row['auth']))),
      hasSecret: row['secret_enc'] !== null,
      signedIn: row['signed_in'] === 1,
      tools: McpTool.array().parse(JSON.parse(String(row['tools']))),
    }))
  }

  getMcpSecrets(id: string): { secret: Uint8Array | null; signIn: Uint8Array | null } {
    const row = this.db.prepare('SELECT secret_enc, sign_in_enc FROM mcp_servers WHERE id = ?').get(id)
    return { secret: (row?.['secret_enc'] ?? null) as Uint8Array | null, signIn: (row?.['sign_in_enc'] ?? null) as Uint8Array | null }
  }

  /** Credentials belong to an address, so changing where a connection leads forgets them. */
  saveMcpServer(id: string | undefined, input: { name: string; url: string; auth: McpAuth; secretEnc?: Uint8Array }): McpServer {
    const serverId = id ?? randomUUID()
    const before = this.listMcpServers().find((server) => server.id === serverId)
    const sameTarget = before?.url === input.url && JSON.stringify(before.auth) === JSON.stringify(input.auth)
    this.transaction(() => {
      this.db
        .prepare('INSERT INTO mcp_servers (id, name, url, auth) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET url = excluded.url, auth = excluded.auth')
        .run(serverId, input.name, input.url, JSON.stringify(input.auth))
      if (before && !sameTarget) this.db.prepare("UPDATE mcp_servers SET secret_enc = NULL, sign_in_enc = NULL, signed_in = 0, tools = '[]' WHERE id = ?").run(serverId)
      if (input.secretEnc) this.db.prepare('UPDATE mcp_servers SET secret_enc = ? WHERE id = ?').run(input.secretEnc, serverId)
      const detail = { name: input.name, url: input.url, auth: input.auth, secretChanged: input.secretEnc !== undefined }
      this.append(null, change('connection', serverId, before ? 'updated' : 'created', detail))
    })
    const saved = this.listMcpServers().find((server) => server.id === serverId)
    if (!saved) throw new Error('The connection was not saved')
    return saved
  }

  setMcpSignIn(id: string, signIn: Uint8Array | null, signedIn = false): void {
    this.db.prepare('UPDATE mcp_servers SET sign_in_enc = ?, signed_in = ? WHERE id = ?').run(signIn, signedIn ? 1 : 0, id)
  }

  setMcpTools(id: string, tools: McpTool[]): void {
    this.transaction(() => {
      this.db.prepare('UPDATE mcp_servers SET tools = ? WHERE id = ?').run(JSON.stringify(tools), id)
      this.append(null, change('connection', id, 'updated', { tools: tools.map(({ name }) => name) }))
    })
  }

  deleteMcpServer(id: string): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id)
      this.append(null, change('connection', id, 'deleted', null))
    })
  }

  listMemories(botId: string): Memory[] {
    return this.db
      .prepare('SELECT * FROM memories WHERE bot_id = ? ORDER BY key')
      .all(botId)
      .map((row) => ({ key: String(row['key']), value: String(row['value']), updatedAt: String(row['updated_at']) }))
  }

  recall(botId: string, key: string): string | null {
    const row = this.db.prepare('SELECT value FROM memories WHERE bot_id = ? AND key = ?').get(botId, key)
    return row ? String(row['value']) : null
  }

  remember(botId: string, key: string, value: string): void {
    const count = Number(this.db.prepare('SELECT count(*) AS n FROM memories WHERE bot_id = ? AND key != ?').get(botId, key)?.['n'])
    if (count >= MAX_MEMORIES) throw new Error(`This bot already has ${MAX_MEMORIES} memories. Forget some first.`)
    this.db
      .prepare('INSERT INTO memories VALUES (?, ?, ?, ?) ON CONFLICT (bot_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
      .run(botId, key, value, new Date().toISOString())
  }

  forget(botId: string, key: string): void {
    this.db.prepare('DELETE FROM memories WHERE bot_id = ? AND key = ?').run(botId, key)
  }

  /** Remembers what a provider says about its models, for costs and checks. */
  saveModels(providerId: string, models: ModelInfo[]): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM models WHERE provider_id = ?').run(providerId)
      const insert = this.db.prepare('INSERT OR REPLACE INTO models VALUES (?, ?, ?)')
      for (const info of models) insert.run(providerId, info.id, JSON.stringify(info))
    })
  }

  hasModels(providerId: string): boolean {
    return this.db.prepare('SELECT 1 FROM models WHERE provider_id = ? LIMIT 1').get(providerId) !== undefined
  }

  /** What is known about a model. A price the user entered wins over the provider's. */
  modelInfo({ providerId, modelId }: ModelRef): ModelInfo | null {
    const row = this.db.prepare('SELECT info FROM models WHERE provider_id = ? AND model_id = ?').get(providerId, modelId)
    const price = this.db.prepare('SELECT input, output FROM prices WHERE provider_id = ? AND model_id = ?').get(providerId, modelId)
    if (!row && !price) return null
    const known = row ? ModelInfo.parse(JSON.parse(String(row['info']))) : { id: modelId, inputPrice: null, outputPrice: null, vision: null, tools: null }
    return price ? { ...known, inputPrice: Number(price['input']), outputPrice: Number(price['output']) } : known
  }

  setPrice({ providerId, modelId }: ModelRef, input: number, output: number): void {
    this.transaction(() => {
      this.db.prepare('INSERT OR REPLACE INTO prices VALUES (?, ?, ?, ?)').run(providerId, modelId, input, output)
      this.append(null, change('price', `${providerId}/${modelId}`, 'updated', { input, output }))
    })
  }

  /** Newest first. */
  runApprovals(runId: string): Approval[] {
    return this.db.prepare('SELECT * FROM approvals WHERE run_id = ? ORDER BY rowid DESC').all(runId).map(toApproval)
  }

  pendingApprovals(): Approval[] {
    return this.db.prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY rowid").all().map(toApproval)
  }

  savePausedRun(runId: string, state: unknown, activeMs: number): void {
    this.db.prepare('INSERT OR REPLACE INTO paused_runs VALUES (?, ?, ?)').run(runId, JSON.stringify(state), Math.round(activeMs))
  }

  getPausedRun(runId: string): { state: unknown; activeMs: number } | null {
    const row = this.db.prepare('SELECT * FROM paused_runs WHERE run_id = ?').get(runId)
    return row ? { state: JSON.parse(String(row['state'])), activeMs: Number(row['active_ms']) } : null
  }

  getRun(id: string): Run | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id)
    return row ? toRun(row) : null
  }

  setRunStatus(id: string, status: 'running' | 'waiting'): Run {
    this.db.prepare('UPDATE runs SET status = ? WHERE id = ?').run(status, id)
    return this.mustGetRun(id)
  }

  isWaiting(botId: string): boolean {
    return this.db.prepare("SELECT 1 FROM runs WHERE bot_id = ? AND status = 'waiting'").get(botId) !== undefined
  }

  createRun(bot: Bot, task: string, parentRunId: string | null = null): Run {
    const run: Run = {
      id: shortId(),
      botId: bot.id,
      botName: bot.config.name,
      parentRunId,
      task,
      status: 'running',
      reason: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    }
    this.db
      .prepare('INSERT INTO runs (id, bot_id, bot_name, parent_run_id, task, status, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(run.id, run.botId, run.botName, parentRunId, run.task, run.status, run.startedAt)
    return run
  }

  finishRun(id: string, status: RunStatus, reason: string | null): Run {
    this.transaction(() => {
      this.db
        .prepare('UPDATE runs SET status = ?, reason = ?, finished_at = ? WHERE id = ?')
        .run(status, reason, new Date().toISOString(), id)
      this.db.prepare("UPDATE approvals SET status = 'cancelled' WHERE run_id = ? AND status = 'pending'").run(id)
      this.db.prepare('DELETE FROM paused_runs WHERE run_id = ?').run(id)
    })
    return this.mustGetRun(id)
  }

  private mustGetRun(id: string): Run {
    const run = this.getRun(id)
    if (!run) throw new Error(`Unknown run ${id}`)
    return run
  }

  listRuns(limit = 200): Run[] {
    return this.db.prepare('SELECT * FROM runs ORDER BY rowid DESC LIMIT ?').all(limit).map(toRun)
  }

  waitingRuns(): Run[] {
    return this.db.prepare("SELECT * FROM runs WHERE status = 'waiting'").all().map(toRun)
  }

  /** Runs this one handed off to that have not finished. */
  openChildren(runId: string): Run[] {
    return this.db.prepare("SELECT * FROM runs WHERE parent_run_id = ? AND status IN ('running', 'waiting')").all(runId).map(toRun)
  }

  unfinishedRuns(): Run[] {
    return this.db.prepare("SELECT * FROM runs WHERE status = 'running'").all().map(toRun)
  }

  append(runId: string | null, event: AuditEvent): AuditRecord {
    const head = this.head()
    const seq = head.seq + 1
    const ts = new Date().toISOString()
    const json = JSON.stringify(event)
    const hash = chainHash(head.hash, seq, runId, ts, json)
    const write = () => {
      this.db.prepare('INSERT INTO audit VALUES (?, ?, ?, ?, ?)').run(seq, runId, ts, json, hash)
      this.db.prepare('UPDATE audit_head SET seq = ?, hash = ? WHERE id = 1').run(seq, hash)
    }
    this.transaction(write)
    return { seq, runId, ts, event }
  }

  runEvents(runId: string): AuditRecord[] {
    return this.db
      .prepare('SELECT * FROM audit WHERE run_id = ? ORDER BY seq')
      .all(runId)
      .map((row) => ({
        seq: Number(row['seq']),
        runId,
        ts: String(row['ts']),
        event: AuditEvent.parse(JSON.parse(String(row['event']))),
      }))
  }

  verify(): VerifyResult {
    let previous = ''
    let expected = 1
    for (const row of this.db.prepare('SELECT * FROM audit ORDER BY seq').iterate()) {
      const seq = Number(row['seq'])
      if (seq !== expected) return { ok: false, seq: expected, problem: 'This entry is missing' }
      const runId = row['run_id'] === null ? null : String(row['run_id'])
      const hash = chainHash(previous, seq, runId, String(row['ts']), String(row['event']))
      if (hash !== row['hash']) return { ok: false, seq, problem: 'This entry was changed after it was written' }
      previous = hash
      expected += 1
    }
    const head = this.head()
    if (head.seq !== expected - 1 || head.hash !== previous) {
      return { ok: false, seq: expected, problem: 'Entries were removed from the end of the log' }
    }
    return { ok: true, count: expected - 1 }
  }

  private head(): { seq: number; hash: string } {
    const row = this.db.prepare('SELECT seq, hash FROM audit_head WHERE id = 1').get()
    if (!row) throw new Error('Audit log head is missing')
    return { seq: Number(row['seq']), hash: String(row['hash']) }
  }
}

function chainHash(previous: string, seq: number, runId: string | null, ts: string, event: string): string {
  return createHash('sha256').update(JSON.stringify([previous, seq, runId, ts, event])).digest('hex')
}

type ConfigChange = Extract<AuditEvent, { type: 'config.changed' }>

function change(entity: ConfigChange['entity'], entityId: string, action: ConfigChange['action'], detail: unknown): ConfigChange {
  return { type: 'config.changed', entity, entityId, action, detail }
}

const shortId = () => randomUUID().replaceAll('-', '').slice(0, 16)

const toBot = (row: Row): Bot => ({
  id: String(row['id']),
  config: BotConfig.parse(JSON.parse(String(row['config']))),
  updatedAt: String(row['updated_at']),
})

const toProvider = (row: Row): Provider => ({
  id: String(row['id']),
  name: String(row['name']),
  baseUrl: String(row['base_url']),
  api: row['api'] === 'responses' ? 'responses' : 'chat',
  hasKey: row['key_enc'] !== null,
})

const toSecret = (row: Row): Secret => ({
  id: String(row['id']),
  name: String(row['name']),
  hosts: JSON.parse(String(row['hosts'])) as string[],
})

const toApproval = (row: Row): Approval => ({
  id: String(row['id']),
  runId: String(row['run_id']),
  subject: ApprovalSubject.parse(JSON.parse(String(row['subject']))),
  status: ApprovalStatus.parse(row['status']),
  answer: row['answer'] === null ? null : String(row['answer']),
  createdAt: String(row['created_at']),
})

const toRun = (row: Row): Run => ({
  id: String(row['id']),
  botId: String(row['bot_id']),
  botName: String(row['bot_name']),
  parentRunId: row['parent_run_id'] === null ? null : String(row['parent_run_id']),
  task: String(row['task']),
  status: RunStatus.parse(row['status']),
  reason: row['reason'] === null ? null : String(row['reason']),
  startedAt: String(row['started_at']),
  finishedAt: row['finished_at'] === null ? null : String(row['finished_at']),
})
