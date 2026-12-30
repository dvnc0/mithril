import { createHash, randomUUID } from 'node:crypto'
import { backup, DatabaseSync } from 'node:sqlite'
import { BotConfig, type Bot } from '../shared/bot.ts'
import type { Chat } from '../shared/chat.ts'
import { AuditEvent, RunStatus, Source, type AuditRecord, type Memory, type Run, type VerifyResult } from '../shared/events.ts'
import type { Asked } from '../shared/ahead.ts'
import { IdeaChange, IdeaStatus, isOpen, isSameChange, type Idea, type IdeaVote, type ImproveInput } from '../shared/ideas.ts'
import type { RunQuery } from '../shared/ipc.ts'
import { ApprovalStatus, ApprovalSubject, type Approval } from '../shared/policy.ts'
import { McpAuth, McpTool, type McpServer } from '../shared/mcp.ts'
import { Verdict } from '../shared/test.ts'
import { ModelInfo, ModelRef } from '../shared/model.ts'
import type { Provider } from '../shared/provider.ts'
import type { Secret } from '../shared/secret.ts'
import { ReviewChoice, visibleIn, type BotVersion, type Workspace } from '../shared/workspace.ts'

// A null workspace means shared. Names are unique within each, which an index sees to.
const SECRETS = `CREATE TABLE IF NOT EXISTS secrets (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, hosts TEXT NOT NULL, value_enc BLOB NOT NULL, workspace_id TEXT
  ) STRICT;`
const MCP_SERVERS = `CREATE TABLE IF NOT EXISTS mcp_servers (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL, auth TEXT NOT NULL, secret_enc BLOB, sign_in_enc BLOB,
    signed_in INTEGER NOT NULL DEFAULT 0, tools TEXT NOT NULL DEFAULT '[]', workspace_id TEXT
  ) STRICT;`

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS bots (id TEXT PRIMARY KEY, config TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS providers (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, base_url TEXT NOT NULL, api TEXT NOT NULL, key_enc BLOB
  ) STRICT;
  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, bot_name TEXT NOT NULL, task TEXT NOT NULL,
    status TEXT NOT NULL, reason TEXT, started_at TEXT NOT NULL, finished_at TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS runs_bot ON runs (bot_id);
  CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, folder TEXT, review TEXT NOT NULL, schedules_paused INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS bot_files (
    bot_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, path TEXT NOT NULL, hash TEXT, synced TEXT, UNIQUE (workspace_id, path)
  ) STRICT;
  ${SECRETS}
  CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL, subject TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS approvals_run ON approvals (run_id);
  CREATE TABLE IF NOT EXISTS paused_runs (run_id TEXT PRIMARY KEY, state TEXT NOT NULL, active_ms INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS conversations (run_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, conversation TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS chats (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL, model TEXT NOT NULL, started_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    busy INTEGER NOT NULL, conversation TEXT, heard INTEGER NOT NULL
  ) STRICT;
  ${MCP_SERVERS}
  CREATE TABLE IF NOT EXISTS memories (
    bot_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (bot_id, key)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS ideas (
    id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, first_run_id TEXT NOT NULL, title TEXT NOT NULL, why TEXT NOT NULL, change TEXT NOT NULL,
    status TEXT NOT NULL, created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS ideas_bot ON ideas (bot_id);
  CREATE TABLE IF NOT EXISTS idea_votes (
    idea_id TEXT NOT NULL, first_run_id TEXT NOT NULL, run_id TEXT NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (idea_id, first_run_id)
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
  CREATE TABLE IF NOT EXISTS texts (hash TEXT PRIMARY KEY, text TEXT NOT NULL) STRICT;
  CREATE INDEX IF NOT EXISTS audit_run ON audit (run_id, seq);
  CREATE INDEX IF NOT EXISTS audit_costs ON audit (ts) WHERE event ->> 'type' = 'model.result';
  CREATE TABLE IF NOT EXISTS audit_head (
    id INTEGER PRIMARY KEY CHECK (id = 1), seq INTEGER NOT NULL, hash TEXT NOT NULL
  ) STRICT;
  INSERT OR IGNORE INTO audit_head VALUES (1, 0, '');
  CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit
    BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit
    BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS texts_no_update BEFORE UPDATE ON texts
    BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS texts_no_delete BEFORE DELETE ON texts
    BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
`

/** Written just like in the index, or SQLite would not use it. */
const MODEL_CALLS = "event ->> 'type' = 'model.result'"
const MAX_MEMORIES = 500
const MAX_VERSIONS = 100
/** So that a misled bot cannot bury the user in ideas. */
const MAX_NEW_IDEAS = 3
const MAX_OPEN_IDEAS = 30
/** For each bot, so that they do not fill the disk. */
const MAX_CONVERSATIONS = 20
const RUNS = 'SELECT *, EXISTS (SELECT 1 FROM conversations WHERE run_id = runs.id) AS has_conversation'
const FIRST_WORKSPACE = 'personal'

/** Which file belongs to a bot, and what both were when they last agreed. `synced` is YAML, since a file names providers. */
export type BotFile = { botId: string; workspaceId: string; path: string; hash: string | null; synced: string | null }

type Row = Record<string, unknown>
type StoredProvider = Omit<Provider, 'id' | 'hasKey'> & { keyEnc: Uint8Array | null }

export class Store {
  private readonly db: DatabaseSync

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;')
    this.db.exec(SCHEMA)
    for (const column of ['parent_run_id', 'test', 'verdict', 'continues']) this.addColumn('runs', column)
    this.addColumn('approvals', 'answer')
    this.addColumn('bots', 'paused')
    for (const column of ['deny_reason', 'decided_at', 'decided_by', 'version']) this.addColumn('ideas', column)
    this.transaction(() => this.addWorkspaces())
  }

  /** Bots from before workspaces go to a first one. Their secrets and connections stay shared, so they work as before. */
  private addWorkspaces(): void {
    if (!this.db.prepare('SELECT 1 FROM workspaces LIMIT 1').get()) {
      this.db.prepare("INSERT INTO workspaces VALUES (?, 'Personal', NULL, 'risky', 0)").run(FIRST_WORKSPACE)
    }
    this.addColumn('bots', 'workspace_id')
    this.db.prepare('UPDATE bots SET workspace_id = ? WHERE workspace_id IS NULL').run(FIRST_WORKSPACE)
    // SQLite cannot drop the old rule that names are unique everywhere, so the tables are made again.
    for (const [table, create, columns] of [
      ['secrets', SECRETS, 'id, name, hosts, value_enc'],
      ['mcp_servers', MCP_SERVERS, 'id, name, url, auth, secret_enc, sign_in_enc, signed_in, tools'],
    ] as const) {
      if (!this.hasColumn(table, 'workspace_id')) {
        this.db.exec(`ALTER TABLE ${table} RENAME TO ${table}_old; ${create}
          INSERT INTO ${table} (${columns}) SELECT ${columns} FROM ${table}_old; DROP TABLE ${table}_old;`)
      }
      this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${table}_name ON ${table} (coalesce(workspace_id, ''), name)`)
    }
  }

  private hasColumn(table: string, column: string): boolean {
    return this.db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(table, column) !== undefined
  }

  /** For databases made before the column existed. */
  private addColumn(table: 'runs' | 'approvals' | 'bots' | 'ideas', column: string): void {
    if (!this.hasColumn(table, column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`)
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

  /** The bots that `workspaceId` holds, which are the only ones that can refer to each other. */
  botsIn(workspaceId: string): Bot[] {
    return this.listBots().filter((bot) => bot.workspaceId === workspaceId)
  }

  /** A new bot goes to `workspaceId`, or else to the first workspace. An existing one stays where it is. */
  saveBot(
    id: string | undefined, config: BotConfig,
    { workspaceId, from, ideaId, paused = false }: { workspaceId?: string; from?: 'folder' | 'restore' | 'idea'; /** The idea that was accepted. */ ideaId?: string; /** For a new bot. */ paused?: boolean } = {},
  ): Bot {
    const before = id === undefined ? null : this.getBot(id)
    if (id !== undefined && !before) throw new Error('That bot no longer exists')
    const home = before?.workspaceId ?? workspaceId ?? this.listWorkspaces()[0]?.id ?? FIRST_WORKSPACE
    if (!this.getWorkspace(home)) throw new Error('That workspace no longer exists')
    const bot: Bot = { id: id ?? shortId(), workspaceId: home, config, updatedAt: new Date().toISOString(), paused: before?.paused ?? paused }
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO bots (id, config, updated_at, workspace_id, paused) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET config = excluded.config, updated_at = excluded.updated_at`,
        )
        .run(bot.id, JSON.stringify(config), bot.updatedAt, home, bot.paused ? '1' : null)
      this.append(null, { ...change('bot', bot.id, id ? 'updated' : 'created', config), workspaceId: home, ...(from && { from }), ...(ideaId !== undefined && { ideaId }) })
      if (before && before.config.name !== config.name) this.renameHandoffs(home, before.config.name, config.name)
      this.proposeIdeas(bot.id, config.ideaVotes, null)
    })
    return bot
  }

  /** Not part of the settings, so that a file or an older version does not bring it back. */
  setPaused(id: string, paused: boolean): Bot {
    return this.transaction(() => {
      this.db.prepare('UPDATE bots SET paused = ? WHERE id = ?').run(paused ? '1' : null, id)
      const bot = this.getBot(id)
      if (!bot) throw new Error('That bot no longer exists')
      this.append(null, change('bot', id, paused ? 'paused' : 'resumed', null))
      return bot
    })
  }

  /** Handoffs refer to bots by name, so they follow a renamed bot. */
  private renameHandoffs(workspaceId: string, from: string, to: string): void {
    for (const { id, config } of this.botsIn(workspaceId)) {
      const { workflow } = config
      if (!workflow?.steps.some((step) => step.type === 'handoff' && step.bot === from)) continue
      const steps = workflow.steps.map((step) => (step.type === 'handoff' && step.bot === from ? { ...step, bot: to } : step))
      this.saveBot(id, { ...config, workflow: { ...workflow, steps } })
    }
  }

  moveBots(ids: string[], workspaceId: string): void {
    this.transaction(() => {
      for (const id of ids) {
        this.db.prepare('UPDATE bots SET workspace_id = ? WHERE id = ?').run(workspaceId, id)
        this.db.prepare('DELETE FROM bot_files WHERE bot_id = ?').run(id)
        this.append(null, { ...change('bot', id, 'moved', null), workspaceId })
      }
    })
  }

  /** What a bot looked like after each save, newest first. Saves that changed nothing are left out. */
  botVersions(id: string): BotVersion[] {
    const rows = this.db
      .prepare("SELECT seq, ts, event FROM audit WHERE run_id IS NULL AND event ->> 'entity' = 'bot' AND event ->> 'entityId' = ? AND event ->> 'action' IN ('created', 'updated') ORDER BY seq DESC LIMIT ?")
      .all(id, MAX_VERSIONS * 2)
    const versions = rows.flatMap((row): BotVersion[] => {
      const event = this.readEvent(row['event'])
      const config = event.type === 'config.changed' ? BotConfig.safeParse(event.detail) : null
      if (event.type !== 'config.changed' || !config?.success) return []
      return [{ seq: Number(row['seq']), savedAt: String(row['ts']), from: event.from ?? null, config: config.data }]
    })
    return versions.filter(({ config }, index) => JSON.stringify(config) !== JSON.stringify(versions[index + 1]?.config)).slice(0, MAX_VERSIONS)
  }

  /** The log entry of the bot's last save. Each save makes it larger, so it tells whether settings someone looked at are still the bot's. */
  settingsSeq(id: string): number {
    const row = this.db
      .prepare("SELECT max(seq) AS seq FROM audit WHERE run_id IS NULL AND event ->> 'type' = 'config.changed' AND event ->> 'entity' = 'bot' AND event ->> 'entityId' = ? AND event ->> 'action' IN ('created', 'updated')")
      .get(id)
    return Number(row?.['seq'] ?? 0)
  }

  /** Small pieces of the app's own state, as JSON. */
  getSetting(key: string): unknown {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key)
    return row ? JSON.parse(String(row['value'])) : null
  }

  setSetting(key: string, value: unknown): void {
    this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?)').run(key, JSON.stringify(value))
  }

  listWorkspaces(): Workspace[] {
    return this.db.prepare('SELECT * FROM workspaces ORDER BY rowid').all().map(toWorkspace)
  }

  getWorkspace(id: string): Workspace | null {
    return this.listWorkspaces().find((workspace) => workspace.id === id) ?? null
  }

  saveWorkspace(id: string | undefined, { name, folder, review, schedulesPaused }: Omit<Workspace, 'id'>): Workspace {
    const before = id === undefined ? null : this.getWorkspace(id)
    if (id !== undefined && !before) throw new Error('That workspace no longer exists')
    const workspace: Workspace = { id: id ?? shortId(), name, folder, review, schedulesPaused }
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO workspaces VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET
             name = excluded.name, folder = excluded.folder, review = excluded.review, schedules_paused = excluded.schedules_paused`,
        )
        .run(workspace.id, name, folder, review, schedulesPaused ? 1 : 0)
      // What was in step with one folder says nothing about another.
      if (before && before.folder !== folder) this.db.prepare('DELETE FROM bot_files WHERE workspace_id = ?').run(workspace.id)
      this.append(null, change('workspace', workspace.id, before ? 'updated' : 'created', { name, folder, review, schedulesPaused }))
    })
    return workspace
  }

  deleteWorkspace(id: string): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM workspaces WHERE id = ?').run(id)
      this.db.prepare('DELETE FROM chats WHERE workspace_id = ?').run(id)
      this.db.prepare('DELETE FROM settings WHERE key = ?').run(`notices:${id}`)
      this.append(null, change('workspace', id, 'deleted', null))
    })
  }

  botFiles(workspaceId: string): BotFile[] {
    return this.db.prepare('SELECT * FROM bot_files WHERE workspace_id = ?').all(workspaceId).map((row) => ({
      botId: String(row['bot_id']),
      workspaceId,
      path: String(row['path']),
      hash: row['hash'] === null ? null : String(row['hash']),
      synced: row['synced'] === null ? null : String(row['synced']),
    }))
  }

  setBotFile({ botId, workspaceId, path, hash, synced }: BotFile): void {
    this.db.prepare('INSERT OR REPLACE INTO bot_files (bot_id, workspace_id, path, hash, synced) VALUES (?, ?, ?, ?, ?)').run(botId, workspaceId, path, hash, synced)
  }

  deleteBot(id: string): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM bot_files WHERE bot_id = ?').run(id)
      this.db.prepare('DELETE FROM bots WHERE id = ?').run(id)
      this.db.prepare('DELETE FROM memories WHERE bot_id = ?').run(id)
      this.db.prepare('DELETE FROM conversations WHERE bot_id = ?').run(id)
      this.db.prepare('DELETE FROM idea_votes WHERE idea_id IN (SELECT id FROM ideas WHERE bot_id = ?)').run(id)
      this.db.prepare('DELETE FROM ideas WHERE bot_id = ?').run(id)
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

  /** The secret that a name means to the bots of a workspace. */
  findSecret(workspaceId: string, name: string): (Secret & { valueEnc: Uint8Array }) | null {
    const found = visibleIn(this.listSecrets(), workspaceId).find((secret) => secret.name === name)
    return found ? this.getSecret(found.id) : null
  }

  getSecret(id: string): (Secret & { valueEnc: Uint8Array }) | null {
    const row = this.db.prepare('SELECT * FROM secrets WHERE id = ?').get(id)
    if (!row || !(row['value_enc'] instanceof Uint8Array)) return null
    return { ...toSecret(row), valueEnc: row['value_enc'] }
  }

  saveSecret(id: string | undefined, secret: { name: string; workspaceId?: string | null; hosts: string[]; valueEnc: Uint8Array }): Secret {
    const { name, workspaceId = null, hosts, valueEnc } = secret
    const secretId = id ?? shortId()
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO secrets (id, name, hosts, value_enc, workspace_id) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET workspace_id = excluded.workspace_id, hosts = excluded.hosts, value_enc = excluded.value_enc`,
        )
        .run(secretId, name, JSON.stringify(hosts), valueEnc, workspaceId)
      this.append(null, change('secret', secretId, id ? 'updated' : 'created', { name, workspaceId, hosts }))
    })
    return { id: secretId, name, workspaceId, hosts }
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
      workspaceId: row['workspace_id'] === null ? null : String(row['workspace_id']),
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
  saveMcpServer(id: string | undefined, input: { name: string; workspaceId?: string | null; url: string; auth: McpAuth; secretEnc?: Uint8Array }): McpServer {
    const serverId = id ?? randomUUID()
    const before = this.listMcpServers().find((server) => server.id === serverId)
    const workspaceId = input.workspaceId ?? null
    const sameTarget = before?.url === input.url && JSON.stringify(before.auth) === JSON.stringify(input.auth)
    this.transaction(() => {
      this.db
        .prepare('INSERT INTO mcp_servers (id, name, url, auth, workspace_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET workspace_id = excluded.workspace_id, url = excluded.url, auth = excluded.auth')
        .run(serverId, input.name, input.url, JSON.stringify(input.auth), workspaceId)
      if (before && !sameTarget) this.db.prepare("UPDATE mcp_servers SET secret_enc = NULL, sign_in_enc = NULL, signed_in = 0, tools = '[]' WHERE id = ?").run(serverId)
      if (input.secretEnc) this.db.prepare('UPDATE mcp_servers SET secret_enc = ? WHERE id = ?').run(input.secretEnc, serverId)
      const detail = { name: input.name, workspaceId, url: input.url, auth: input.auth, secretChanged: input.secretEnc !== undefined }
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

  /** Oldest first. */
  listIdeas(botId: string): Idea[] {
    return this.db.prepare('SELECT *, (SELECT count(*) FROM idea_votes WHERE idea_id = ideas.id) AS votes FROM ideas WHERE bot_id = ? ORDER BY rowid').all(botId).map(toIdea)
  }

  getIdea(id: string): Idea | null {
    const row = this.db.prepare('SELECT *, (SELECT count(*) FROM idea_votes WHERE idea_id = ideas.id) AS votes FROM ideas WHERE id = ?').get(id)
    return row ? toIdea(row) : null
  }

  /** Oldest first. */
  ideaVotes(ideaId: string): IdeaVote[] {
    return this.db.prepare('SELECT run_id, reason, created_at FROM idea_votes WHERE idea_id = ? ORDER BY rowid').all(ideaId).map((row) => ({
      runId: String(row['run_id']),
      reason: String(row['reason']),
      createdAt: String(row['created_at']),
    }))
  }

  /** Marks an idea as accepted. `version` is the one of the bot that this saved, if any, and `change` what was made. */
  acceptIdea(id: string, change: IdeaChange, version: number | null, by: Source): Idea {
    return this.transaction(() => {
      const idea = this.ideaToAccept(id, by)
      this.db.prepare("UPDATE ideas SET status = 'accepted', decided_at = ?, decided_by = ?, version = ? WHERE id = ?").run(new Date().toISOString(), by, version === null ? null : String(version), id)
      this.append(null, { type: 'idea.accepted', ideaId: id, botId: idea.botId, title: idea.title, change, version, by })
      return this.getIdea(id) as Idea
    })
  }

  /** Of an open idea. The bot's later briefings say it was denied, with the reason. */
  denyIdea(id: string, reason: string | null, by: Source): Idea {
    return this.transaction(() => {
      const idea = this.ideaToDecide(id, 'open')
      this.db.prepare("UPDATE ideas SET status = 'denied', deny_reason = ?, decided_at = ?, decided_by = ? WHERE id = ?").run(reason, new Date().toISOString(), by, id)
      this.append(null, { type: 'idea.denied', ideaId: id, botId: idea.botId, title: idea.title, reason, by })
      return this.getIdea(id) as Idea
    })
  }

  /** A denied idea collects votes again. The votes it had are gone, so runs that voted before can vote again too. */
  reopenIdea(id: string, by: Source): Idea {
    return this.transaction(() => {
      const idea = this.ideaToDecide(id, 'denied')
      this.db.prepare('DELETE FROM idea_votes WHERE idea_id = ?').run(id)
      this.db.prepare("UPDATE ideas SET status = 'collecting', deny_reason = NULL, decided_at = NULL, decided_by = NULL WHERE id = ?").run(id)
      this.append(null, { type: 'idea.reopened', ideaId: id, botId: idea.botId, title: idea.title, by })
      return this.getIdea(id) as Idea
    })
  }

  /** In the window, the user can accept an idea before it has enough votes. Other programs have to wait for them. */
  ideaToAccept(id: string, by: Source): Idea {
    return this.ideaToDecide(id, by === 'user' ? 'open' : 'proposed')
  }

  /** Throws unless the idea can be decided that way. */
  private ideaToDecide(id: string, wanted: 'proposed' | 'open' | 'denied'): Idea {
    const idea = this.getIdea(id)
    if (!idea) throw new Error(`There is no idea ${id}`)
    if (wanted === 'denied') {
      if (idea.status !== 'denied') throw new Error('Only a denied idea can be reopened')
    } else if (!isOpen(idea)) {
      throw new Error(`This idea was already ${idea.status}`)
    } else if (wanted === 'proposed' && idea.status !== 'proposed') {
      throw new Error('This idea does not have enough votes yet. Deny it, or ask for fewer votes in the bot’s settings')
    }
    return idea
  }

  /** Keeps an idea of the bot whose run this is, with the run's vote. An open idea for the same change gets the vote instead. */
  suggestIdea(run: Run, { title, why, happened, change }: Omit<Extract<ImproveInput, { action: 'suggest' }>, 'action'>): { ideaId: string; isNew: boolean; records: AuditRecord[] } {
    return this.transaction(() => {
      const { id: runId, botId } = run
      const ideas = this.listIdeas(botId)
      const same = ideas.filter((idea) => isSameChange(idea.change, change))
      const known = same.find(isOpen)
      if (known) return { ideaId: known.id, isNew: false, records: this.voteForIdea(run, known.id, happened) }
      if (same.some(({ status }) => status === 'denied')) throw new Error('The user turned this change down. Do not suggest it again')
      const firstRunId = this.firstRunOf(run)
      const count = Number(this.db.prepare('SELECT count(*) AS n FROM ideas WHERE bot_id = ? AND first_run_id = ?').get(botId, firstRunId)?.['n'])
      if (count >= MAX_NEW_IDEAS) throw new Error(`A run can suggest at most ${MAX_NEW_IDEAS} new ideas`)
      if (ideas.filter(isOpen).length >= MAX_OPEN_IDEAS) throw new Error('This bot has too many open ideas for another one. Vote for one of them if it would have helped')
      const ideaId = shortId()
      this.db
        .prepare("INSERT INTO ideas (id, bot_id, first_run_id, title, why, change, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'collecting', ?)")
        .run(ideaId, botId, firstRunId, title, why, JSON.stringify(change), new Date().toISOString())
      const suggested = this.append(runId, { type: 'idea.suggested', ideaId, botId, title, why, change })
      return { ideaId, isNew: true, records: [suggested, ...this.voteForIdea(run, ideaId, happened)] }
    })
  }

  /** Counts once for a run and all that go on with its conversation. Without records, it had voted before. */
  voteForIdea(run: Run, ideaId: string, reason: string): AuditRecord[] {
    return this.transaction(() => {
      const { id: runId, botId } = run
      const idea = this.listIdeas(botId).find(({ id }) => id === ideaId)
      if (!idea) throw new Error(`There is no idea ${ideaId}. Your briefing lists the ideas you can vote for`)
      if (!isOpen(idea)) throw new Error(`The user already ${idea.status} idea ${ideaId}, so it takes no more votes`)
      const { changes } = this.db
        .prepare('INSERT OR IGNORE INTO idea_votes (idea_id, first_run_id, run_id, reason, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(ideaId, this.firstRunOf(run), runId, reason, new Date().toISOString())
      if (changes === 0) return []
      const voted = this.append(runId, { type: 'idea.voted', ideaId, botId, reason })
      return [voted, ...this.proposeIdeas(botId, this.getBot(botId)?.config.ideaVotes ?? null, runId)]
    })
  }

  /** Marks the ideas that have enough votes. They stay proposed if the user asks for more later. */
  private proposeIdeas(botId: string, needed: number | null, runId: string | null): AuditRecord[] {
    if (needed === null) return []
    return this.listIdeas(botId).filter(({ status, votes }) => status === 'collecting' && votes >= needed).map(({ id, title, votes }) => {
      this.db.prepare("UPDATE ideas SET status = 'proposed' WHERE id = ?").run(id)
      return this.append(runId, { type: 'idea.proposed', ideaId: id, botId, title, votes })
    })
  }

  /** The run that began the conversation which this one goes on with. */
  private firstRunOf({ id, continues }: Run): string {
    if (continues === null) return id
    const earlier = this.getRun(continues)
    return earlier ? this.firstRunOf(earlier) : continues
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
    const known = row ? ModelInfo.parse(JSON.parse(String(row['info']))) : { id: modelId, inputPrice: null, outputPrice: null, vision: null, tools: null, maxOutput: null, context: null }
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
    const row = this.db.prepare(`${RUNS} FROM runs WHERE id = ?`).get(id)
    return row ? toRun(row) : null
  }

  setRunStatus(id: string, status: 'running' | 'waiting'): Run {
    this.db.prepare('UPDATE runs SET status = ? WHERE id = ?').run(status, id)
    return this.mustGetRun(id)
  }

  isWaiting(botId: string): boolean {
    return this.db.prepare("SELECT 1 FROM runs WHERE bot_id = ? AND status = 'waiting'").get(botId) !== undefined
  }

  createRun(bot: Bot, task: string, parentRunId: string | null = null, test: string | null = null, continues: string | null = null): Run {
    const run: Run = {
      id: shortId(),
      botId: bot.id,
      botName: bot.config.name,
      parentRunId,
      test,
      verdict: null,
      continues,
      hasConversation: false,
      task,
      status: 'running',
      reason: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    }
    this.db
      .prepare('INSERT INTO runs (id, bot_id, bot_name, parent_run_id, test, continues, task, status, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(run.id, run.botId, run.botName, parentRunId, test, continues, run.task, run.status, run.startedAt)
    return run
  }

  setVerdict(id: string, verdict: Verdict): void {
    this.db.prepare('UPDATE runs SET verdict = ? WHERE id = ?').run(JSON.stringify(verdict), id)
  }

  /** The latest runs of a bot's tests, newest first, with the settings they used. */
  testRuns(botId: string): { run: Run; config: BotConfig }[] {
    return this.db
      .prepare(
        `${RUNS}, (SELECT event FROM audit WHERE run_id = runs.id ORDER BY seq LIMIT 1) AS started
         FROM runs WHERE bot_id = ? AND test IS NOT NULL ORDER BY rowid DESC LIMIT 300`,
      )
      .all(botId)
      .flatMap((row) => {
        const event = row['started'] === null ? null : this.readEvent(row['started'])
        return event?.type === 'run.started' ? [{ run: toRun(row), config: event.config }] : []
      })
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

  /** Lets a run that had ended go on. What the user refused before is asked again. */
  reopenRun(id: string): Run {
    this.db.prepare("UPDATE runs SET status = 'running', reason = NULL, finished_at = NULL WHERE id = ?").run(id)
    this.db.prepare("UPDATE approvals SET status = 'used' WHERE run_id = ? AND status = 'denied'").run(id)
    return this.mustGetRun(id)
  }

  /** Keeps what was said in a run, and forgets the oldest of its bot. */
  saveConversation({ id, botId }: Run, conversation: unknown): void {
    this.transaction(() => {
      this.db.prepare('INSERT OR REPLACE INTO conversations VALUES (?, ?, ?)').run(id, botId, JSON.stringify(conversation))
      this.db
        .prepare('DELETE FROM conversations WHERE bot_id = ? AND run_id NOT IN (SELECT run_id FROM conversations WHERE bot_id = ? ORDER BY rowid DESC LIMIT ?)')
        .run(botId, botId, MAX_CONVERSATIONS)
    })
  }

  conversationOf(runId: string): unknown {
    const row = this.db.prepare('SELECT conversation FROM conversations WHERE run_id = ?').get(runId)
    return row ? JSON.parse(String(row['conversation'])) : null
  }

  /** Newest first. Null means all of them. */
  listChats(workspaceId: string | null): Chat[] {
    return this.db.prepare('SELECT * FROM chats WHERE workspace_id = coalesce(?, workspace_id) ORDER BY updated_at DESC, rowid DESC').all(workspaceId).map(toChat)
  }

  getChat(id: string): Chat | null {
    const row = this.db.prepare('SELECT * FROM chats WHERE id = ?').get(id)
    return row ? toChat(row) : null
  }

  createChat(workspaceId: string, title: string, model: ModelRef): Chat {
    if (!this.getWorkspace(workspaceId)) throw new Error('That workspace no longer exists')
    const id = randomUUID()
    const now = new Date().toISOString()
    this.db.prepare('INSERT INTO chats VALUES (?, ?, ?, ?, ?, ?, 0, NULL, 0)').run(id, workspaceId, title, JSON.stringify(model), now, now)
    return { id, workspaceId, title, model, startedAt: now, updatedAt: now, busy: false }
  }

  updateChat(id: string, { model, busy }: Pick<Chat, 'model' | 'busy'>): void {
    this.db.prepare('UPDATE chats SET model = ?, busy = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(model), busy ? 1 : 0, new Date().toISOString(), id)
  }

  /** The assistant's side of a chat, and the last log entry of the user that is part of it. */
  chatMemory(id: string): { conversation: unknown; heard: number } {
    const row = this.db.prepare('SELECT conversation, heard FROM chats WHERE id = ?').get(id)
    return { conversation: row?.['conversation'] == null ? null : JSON.parse(String(row['conversation'])), heard: Number(row?.['heard'] ?? 0) }
  }

  saveChatMemory(id: string, conversation: unknown, heard: number): void {
    this.db.prepare('UPDATE chats SET conversation = ?, heard = ? WHERE id = ?').run(JSON.stringify(conversation), heard, id)
  }

  /** The log keeps what was said. */
  deleteChat(id: string): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM chats WHERE id = ?').run(id)
      this.append(id, { type: 'chat.deleted' })
    })
  }

  private mustGetRun(id: string): Run {
    const run = this.getRun(id)
    if (!run) throw new Error(`Unknown run ${id}`)
    return run
  }

  /** Newest first. */
  listRuns({ id, botId, search, open, before, limit = 200 }: RunQuery = {}): Run[] {
    const conditions: [string, ...string[]][] = [
      ...(id === undefined ? [] : [['id = ?', id] as [string, string]]),
      ...(botId === undefined ? [] : [['bot_id = ?', botId] as [string, string]]),
      ...(search?.trim() ? [["instr(lower(bot_name || ' ' || task), lower(?)) > 0", search.trim()] as [string, string]] : []),
      ...(open ? [["status IN ('running', 'waiting')"] as [string]] : []),
      ...(before === undefined ? [] : [['rowid < (SELECT rowid FROM runs WHERE id = ?)', before] as [string, string]]),
    ]
    const where = conditions.length > 0 ? `WHERE ${conditions.map(([condition]) => condition).join(' AND ')}` : ''
    return this.db.prepare(`${RUNS} FROM runs ${where} ORDER BY rowid DESC LIMIT ?`).all(...conditions.flatMap(([, ...values]) => values), limit).map(toRun)
  }

  /** Runs since then that ended badly, newest first. Tests are meant to find problems, and a handoff fails in the run that made it. */
  problemRuns(since: Date, limit: number): Run[] {
    return this.db
      .prepare(`${RUNS} FROM runs WHERE status IN ('failed', 'limit', 'interrupted') AND started_at >= ? AND test IS NULL AND parent_run_id IS NULL ORDER BY rowid DESC LIMIT ?`)
      .all(since.toISOString(), limit)
      .map(toRun)
  }

  /** What a bot asked for lately, newest first. */
  askedBy(botId: string): Asked[] {
    return this.db
      .prepare(
        `SELECT subject, status = 'denied' AND NOT EXISTS (
             SELECT 1 FROM audit WHERE audit.run_id = approvals.run_id AND event ->> 'type' = 'approval.decided' AND event ->> 'approvalId' = approvals.id AND event ->> 'by' = 'timeout'
           ) AS refused
         FROM approvals WHERE run_id IN (SELECT id FROM runs WHERE bot_id = ?) ORDER BY rowid DESC LIMIT 300`,
      )
      .all(botId)
      .map((row) => ({ subject: ApprovalSubject.parse(JSON.parse(String(row['subject']))), refused: row['refused'] === 1 }))
  }

  waitingRuns(): Run[] {
    return this.db.prepare(`${RUNS} FROM runs WHERE status = 'waiting'`).all().map(toRun)
  }

  /** Runs this one handed off to that have not finished. */
  openChildren(runId: string): Run[] {
    return this.db.prepare(`${RUNS} FROM runs WHERE parent_run_id = ? AND status IN ('running', 'waiting')`).all(runId).map(toRun)
  }

  unfinishedRuns(): Run[] {
    return this.db.prepare(`${RUNS} FROM runs WHERE status = 'running'`).all().map(toRun)
  }

  append(runId: string | null, event: AuditEvent): AuditRecord {
    const head = this.head()
    const seq = head.seq + 1
    const ts = new Date().toISOString()
    const texts = new Map<string, string>()
    const json = JSON.stringify(mapFiles(event, ({ text, ...file }) => {
      if (typeof text !== 'string') return { ...file, text }
      const textHash = sha256(text)
      texts.set(textHash, text)
      return { ...file, textHash }
    }))
    const hash = chainHash(head.hash, seq, runId, ts, json)
    const write = () => {
      for (const [textHash, text] of texts) this.db.prepare('INSERT OR IGNORE INTO texts VALUES (?, ?)').run(textHash, text)
      this.db.prepare('INSERT INTO audit VALUES (?, ?, ?, ?, ?)').run(seq, runId, ts, json, hash)
      this.db.prepare('UPDATE audit_head SET seq = ?, hash = ? WHERE id = 1').run(seq, hash)
    }
    this.transaction(write)
    return { seq, runId, ts, event }
  }

  /** Puts back the texts that `append` keeps apart. */
  private readEvent(json: unknown): AuditEvent {
    return AuditEvent.parse(mapFiles(JSON.parse(String(json)), ({ textHash, ...file }) =>
      typeof textHash === 'string' ? { ...file, text: this.textOf(textHash) ?? '(This text is missing from the log)' } : file))
  }

  private textOf(hash: string): string | null {
    const row = this.db.prepare('SELECT text FROM texts WHERE hash = ?').get(hash)
    return row ? String(row['text']) : null
  }

  /** Dollars for the model calls in a period, as far as their prices were known. */
  spent(from: Date, to: Date): number {
    const row = this.db.prepare(`SELECT total(event ->> 'costUsd') AS cost FROM audit WHERE ${MODEL_CALLS} AND ts >= ? AND ts < ?`).get(from.toISOString(), to.toISOString())
    return Number(row?.['cost'])
  }

  /** The same for each bot and model. Build chats have no bot. */
  spending(from: Date, to: Date): { botId: string; botName: string; modelId: string; costUsd: number; tokens: number; calls: number; unpriced: number }[] {
    return this.db
      .prepare(
        `SELECT coalesce(runs.bot_id, '') AS bot_id, coalesce(max(runs.bot_name), '') AS bot_name, event ->> 'modelId' AS model_id, count(*) AS calls,
           total(event ->> 'costUsd') AS cost, total(event ->> '$.usage.totalTokens') AS tokens,
           sum(event ->> '$.usage.totalTokens' IS NOT NULL AND event ->> 'costUsd' IS NULL) AS unpriced
         FROM audit LEFT JOIN runs ON runs.id = audit.run_id WHERE ${MODEL_CALLS} AND ts >= ? AND ts < ? GROUP BY runs.bot_id, model_id`,
      )
      .all(from.toISOString(), to.toISOString())
      .map((row) => ({
        botId: String(row['bot_id']), botName: String(row['bot_name']), modelId: String(row['model_id'] ?? ''),
        costUsd: Number(row['cost']), tokens: Number(row['tokens']), calls: Number(row['calls']), unpriced: Number(row['unpriced']),
      }))
  }

  /** Newest first. Months are local, like the user's calendar. */
  spendingByMonth(from: Date): { month: string; costUsd: number }[] {
    return this.db
      .prepare(`SELECT strftime('%Y-%m', ts, 'localtime') AS month, total(event ->> 'costUsd') AS cost FROM audit WHERE ${MODEL_CALLS} AND ts >= ? GROUP BY month ORDER BY month DESC`)
      .all(from.toISOString())
      .map((row) => ({ month: String(row['month']), costUsd: Number(row['cost']) }))
  }

  /** Hashes of stored files that the log mentions since then, or ever. */
  filesSince(kind: 'pictures' | 'files', since: Date | null): Set<string> {
    const [types, key] = kind === 'pictures' ? ["'tool.result'", 'image'] : ["'artifact.saved', 'file.uploaded'", 'hash']
    const rows = this.db.prepare(`SELECT DISTINCT event ->> '${key}' AS hash FROM audit WHERE ts >= ? AND event ->> 'type' IN (${types}) AND event ->> '${key}' IS NOT NULL`).all(since?.toISOString() ?? '')
    return new Set(rows.map((row) => String(row['hash'])))
  }

  async backupTo(path: string): Promise<void> {
    await backup(this.db, path)
  }

  /** Checks a database from a backup, and makes sure that nothing in it starts by itself. */
  prepareRestored(createdAt: string): void {
    if (this.db.prepare('PRAGMA quick_check').get()?.['quick_check'] !== 'ok') throw new Error('The database in this backup is damaged')
    this.listBots()
    this.transaction(() => {
      this.db.exec("UPDATE workspaces SET schedules_paused = 1; DELETE FROM settings WHERE key IN ('schedules', 'triggers')")
      this.append(null, { type: 'backup.restored', createdAt })
    })
  }

  runEvents(runId: string): AuditRecord[] {
    return this.db
      .prepare('SELECT * FROM audit WHERE run_id = ? ORDER BY seq')
      .all(runId)
      .map((row) => ({
        seq: Number(row['seq']),
        runId,
        ts: String(row['ts']),
        event: this.readEvent(row['event']),
      }))
  }

  verify(): VerifyResult {
    let previous = ''
    let expected = 1
    const intact = new Set<string>()
    for (const row of this.db.prepare('SELECT * FROM audit ORDER BY seq').iterate()) {
      const seq = Number(row['seq'])
      if (seq !== expected) return { ok: false, seq: expected, problem: 'This entry is missing' }
      const runId = row['run_id'] === null ? null : String(row['run_id'])
      const hash = chainHash(previous, seq, runId, String(row['ts']), String(row['event']))
      if (hash !== row['hash']) return { ok: false, seq, problem: 'This entry was changed after it was written' }
      const texts = new Set<string>()
      if (String(row['event']).includes('"textHash"')) {
        mapFiles(JSON.parse(String(row['event'])), (file) => {
          if (typeof file['textHash'] === 'string') texts.add(file['textHash'])
          return file
        })
      }
      for (const textHash of texts) {
        if (intact.has(textHash)) continue
        const text = this.textOf(textHash)
        if (text === null || sha256(text) !== textHash) return { ok: false, seq, problem: 'A reference file of this entry was changed or removed' }
        intact.add(textHash)
      }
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

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const isGroup = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Changes the reference files in the settings that an event holds. Their texts are long and the same in run after run, so the
 * log keeps each text once and names it by its hash, which the chain covers.
 */
function mapFiles(event: unknown, change: (file: Row) => Row): unknown {
  if (!isGroup(event)) return event
  const key = event['type'] === 'run.started' || event['type'] === 'run.reopened' ? 'config' : event['type'] === 'config.changed' && event['entity'] === 'bot' ? 'detail' : null
  const config = key && event[key]
  if (!key || !isGroup(config) || !Array.isArray(config['files'])) return event
  return { ...event, [key]: { ...config, files: config['files'].map((file: unknown) => (isGroup(file) ? change(file) : file)) } }
}

function chainHash(previous: string, seq: number, runId: string | null, ts: string, event: string): string {
  return createHash('sha256').update(JSON.stringify([previous, seq, runId, ts, event])).digest('hex')
}

type ConfigChange = Extract<AuditEvent, { type: 'config.changed' }>

function change(entity: ConfigChange['entity'], entityId: string, action: ConfigChange['action'], detail: unknown): ConfigChange {
  return { type: 'config.changed', entity, entityId, action, detail }
}

const shortId = () => randomUUID().replaceAll('-', '').slice(0, 16)

const toChat = (row: Row): Chat => ({
  id: String(row['id']),
  workspaceId: String(row['workspace_id']),
  title: String(row['title']),
  model: ModelRef.parse(JSON.parse(String(row['model']))),
  startedAt: String(row['started_at']),
  updatedAt: String(row['updated_at']),
  busy: Boolean(row['busy']),
})

const toBot = (row: Row): Bot => ({
  id: String(row['id']),
  workspaceId: String(row['workspace_id']),
  config: BotConfig.parse(JSON.parse(String(row['config']))),
  updatedAt: String(row['updated_at']),
  paused: row['paused'] === '1',
})

const toWorkspace = (row: Row): Workspace => ({
  id: String(row['id']),
  name: String(row['name']),
  folder: row['folder'] === null ? null : String(row['folder']),
  review: ReviewChoice.parse(row['review']),
  schedulesPaused: row['schedules_paused'] === 1,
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
  workspaceId: row['workspace_id'] === null ? null : String(row['workspace_id']),
  hosts: JSON.parse(String(row['hosts'])) as string[],
})

const toIdea = (row: Row): Idea => ({
  id: String(row['id']),
  botId: String(row['bot_id']),
  title: String(row['title']),
  why: String(row['why']),
  change: IdeaChange.parse(JSON.parse(String(row['change']))),
  status: IdeaStatus.parse(row['status']),
  votes: Number(row['votes']),
  createdAt: String(row['created_at']),
  denyReason: row['deny_reason'] === null ? null : String(row['deny_reason']),
  decidedAt: row['decided_at'] === null ? null : String(row['decided_at']),
  decidedBy: row['decided_by'] === null ? null : Source.parse(row['decided_by']),
  version: row['version'] === null ? null : Number(row['version']),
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
  test: row['test'] === null ? null : String(row['test']),
  continues: row['continues'] === null ? null : String(row['continues']),
  hasConversation: row['has_conversation'] === 1,
  verdict: row['verdict'] === null ? null : Verdict.parse(JSON.parse(String(row['verdict']))),
  task: String(row['task']),
  status: RunStatus.parse(row['status']),
  reason: row['reason'] === null ? null : String(row['reason']),
  startedAt: String(row['started_at']),
  finishedAt: row['finished_at'] === null ? null : String(row['finished_at']),
})
