import { z } from 'zod'
import { BotConfig } from './bot.ts'
import type { Chat } from './chat.ts'
import { IdeaChange } from './ideas.ts'
import { ApprovalSubject, type Approval } from './policy.ts'
import { Software } from './software.ts'
import { Verdict } from './test.ts'
import { Step } from './workflow.ts'

/** One step tried by itself, with examples in place of what earlier steps would have given. */
export const Trial = z.object({ step: Step, values: z.record(z.string(), z.string()) })
export type Trial = z.infer<typeof Trial>

export const RunStatus = z.enum(['running', 'waiting', 'completed', 'stopped', 'limit', 'failed', 'interrupted'])
export type RunStatus = z.infer<typeof RunStatus>

/** Who asked for something: the user in the window or by a message from elsewhere, a schedule, another bot, or a program using the CLI or MCP server. `timeout` says no when nobody answered in time. */
export const Source = z.enum(['user', 'schedule', 'handoff', 'computer', 'cli', 'mcp', 'remote', 'trigger', 'timeout'])
export type Source = z.infer<typeof Source>

const Usage = z.object({ inputTokens: z.number(), outputTokens: z.number(), totalTokens: z.number() })

/** Events the agent worker may report. Everything else is written by the main process itself. */
export const WorkerEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('model.call'), modelId: z.string(), reason: z.string().nullable().default(null) }),
  z.object({
    type: z.literal('model.result'),
    text: z.string(),
    stopReason: z.string().nullable(),
    usage: Usage.nullable(),
    /** Empty in logs from before bots could use several models. */
    modelId: z.string().default(''),
    /** Dollars, from the price when it was used. Null when the price is unknown. */
    costUsd: z.number().nullable().default(null),
    durationMs: z.number(),
    error: z.string().nullable(),
    /** A summary is for the bot itself and never its answer. */
    purpose: z.enum(['work', 'summary']).default('work'),
  }),
  z.object({
    type: z.literal('tool.call'), toolUseId: z.string(), name: z.string(), input: z.unknown(),
    /** Set when a rule or the user said no, so the tool did not run. */
    refused: z.literal(true).optional(),
  }),
  z.object({
    type: z.literal('tool.result'),
    toolUseId: z.string(),
    name: z.string(),
    status: z.enum(['success', 'error']),
    output: z.string(),
    /** Hash of a screenshot in the blob store. */
    image: z.string().nullable().default(null),
    durationMs: z.number(),
  }),
])
export type WorkerEvent = z.infer<typeof WorkerEvent>

export const AuditEvent = z.discriminatedUnion('type', [
  ...WorkerEvent.options,
  z.object({ type: z.literal('run.started'), botId: z.string(), config: BotConfig, task: z.string(), parentRunId: z.string().nullable().default(null), trigger: Source.default('user'), test: z.string().nullable().default(null),
    /** The finished run whose conversation this one goes on with. */
    continues: z.string().nullable().default(null), trial: Trial.nullable().default(null) }),
  /** A run that had ended goes on at `stepId`, with the settings the bot has now. */
  z.object({ type: z.literal('run.reopened'), config: BotConfig, stepId: z.string(), by: Source }),
  z.object({ type: z.literal('user.message'), text: z.string(), by: Source }),
  /** The bot got this many more of the user's messages. */
  z.object({ type: z.literal('messages.read'), count: z.number() }),
  /** Entries of a build chat have the chat's id in place of a run's. */
  z.object({ type: z.literal('chat.started'), workspaceId: z.string() }),
  /** The user wants this plan to be built. `plan` and `draft` are the numbers of the log entries that proposed them. */
  z.object({ type: z.literal('chat.approved'), plan: z.number() }),
  z.object({ type: z.literal('chat.saved'), draft: z.number(), botId: z.string(), botName: z.string() }),
  /** The assistant's turn is over, and the user can write again. */
  z.object({ type: z.literal('chat.finished'), status: z.enum(['completed', 'stopped', 'limit', 'failed', 'interrupted']), reason: z.string().nullable() }),
  z.object({ type: z.literal('chat.deleted') }),
  /** Installing software can take minutes, so it is said before it starts. */
  z.object({ type: z.literal('software.installing'), software: Software }),
  /** Another program changed something. Comes just before what it did. */
  z.object({ type: z.literal('control.used'), source: Source, action: z.string(), target: z.string().nullable() }),
  z.object({ type: z.literal('schedule.skipped'), botId: z.string(), reason: z.string() }),
  /** Written before a message for the user leaves this computer. */
  z.object({ type: z.literal('notice.sent'), workspaceId: z.string(), to: z.string(), text: z.string() }),
  z.object({ type: z.literal('notice.failed'), workspaceId: z.string(), to: z.string(), reason: z.string() }),
  /** Stored files that were older than the user wants to keep. */
  z.object({ type: z.literal('files.deleted'), count: z.number(), bytes: z.number() }),
  z.object({ type: z.literal('backup.created'), to: z.string() }),
  /** Everything before this comes from a backup made at that time. */
  z.object({ type: z.literal('backup.restored'), createdAt: z.string() }),
  z.object({ type: z.literal('trigger.failed'), botId: z.string(), reason: z.string() }),
  z.object({ type: z.literal('sandbox.started'), container: z.string(), image: z.string() }),
  z.object({
    type: z.literal('network.request'),
    host: z.string(),
    method: z.string(),
    path: z.string().nullable(),
    allowed: z.boolean(),
    reason: z.string().nullable(),
    /** Set for what the browser asked for, which can be part of any page that is open. */
    fromBrowser: z.literal(true).optional(),
    /** Set when it was only held back because the user had not answered yet. The answer is in `approval.decided`. */
    undecided: z.literal(true).optional(),
  }),
  z.object({ type: z.literal('secret.used'), name: z.string(), host: z.string() }),
  z.object({ type: z.literal('artifact.saved'), name: z.string(), path: z.string(), hash: z.string(), size: z.number() }),
  /** A copy for the folder the user chose. `problem` says why there is none. */
  z.object({ type: z.literal('artifact.delivered'), name: z.string(), hash: z.string(), to: z.string(), problem: z.string().nullable() }),
  z.object({ type: z.literal('artifact.exported'), name: z.string(), hash: z.string() }),
  z.object({ type: z.literal('file.uploaded'), botId: z.string(), name: z.string(), size: z.number(), hash: z.string() }),
  z.object({ type: z.literal('user.control'), taken: z.boolean() }),
  z.object({ type: z.literal('step.started'), stepId: z.string(), kind: z.string() }),
  /** A try of the step failed, and it starts over. `tries` counts the failed ones so far. Only the last try is followed by `step.finished`. */
  z.object({ type: z.literal('step.retrying'), stepId: z.string(), tries: z.number(), reason: z.string() }),
  z.object({
    type: z.literal('step.finished'),
    stepId: z.string(),
    status: z.enum(['success', 'error']),
    /** Which way the workflow continues. */
    port: z.string(),
    /** What later steps can refer to. */
    values: z.record(z.string(), z.string()),
    /** Set when this ended the run and trying again is wrong, such as after the user said no. A bot that handed work to this one then does not repeat it. */
    final: z.literal(true).optional(),
  }),
  z.object({
    type: z.literal('handoff.started'), stepId: z.string(), botId: z.string(), botName: z.string(), childRunId: z.string(), files: z.array(z.string()),
  }),
  z.object({ type: z.literal('approval.requested'), approvalId: z.string(), subject: ApprovalSubject }),
  z.object({ type: z.literal('approval.decided'), approvalId: z.string(), subject: ApprovalSubject, approved: z.boolean(), answer: z.string().nullable().default(null), by: Source.default('user') }),
  /** A bot had an idea for its own setup. Its first vote comes right after. */
  z.object({ type: z.literal('idea.suggested'), ideaId: z.string(), botId: z.string(), title: z.string(), why: z.string(), change: IdeaChange }),
  /** `reason` says how the idea would have helped in this run. */
  z.object({ type: z.literal('idea.voted'), ideaId: z.string(), botId: z.string(), reason: z.string() }),
  /** An idea has enough votes, because of a vote or because the user asks for fewer now. */
  z.object({ type: z.literal('idea.proposed'), ideaId: z.string(), botId: z.string(), title: z.string(), votes: z.number() }),
  /** `change` is what was made, with the user's edits. `version` is the one it saved, and null if it saved none: for a note, or when the bot already had it. */
  z.object({ type: z.literal('idea.accepted'), ideaId: z.string(), botId: z.string(), title: z.string(), change: IdeaChange, version: z.number().nullable(), by: Source }),
  z.object({ type: z.literal('idea.denied'), ideaId: z.string(), botId: z.string(), title: z.string(), reason: z.string().nullable(), by: Source }),
  /** A denied idea collects votes again, from none. */
  z.object({ type: z.literal('idea.reopened'), ideaId: z.string(), botId: z.string(), title: z.string(), by: Source }),
  /** The bot is done with a test, and a model starts to compare its answer with what was expected. */
  z.object({ type: z.literal('test.judging') }),
  z.object({ type: z.literal('test.finished'), test: z.string(), ...Verdict.shape }),
  z.object({ type: z.literal('run.paused') }),
  z.object({ type: z.literal('run.resumed'), newComputer: z.boolean() }),
  z.object({ type: z.literal('run.stop_requested'), by: z.enum(['user', 'time limit', 'app exit']) }),
  z.object({ type: z.literal('run.finished'), status: RunStatus, reason: z.string().nullable() }),
  z.object({
    type: z.literal('config.changed'),
    entity: z.enum(['bot', 'provider', 'computer', 'secret', 'memory', 'price', 'connection', 'workspace', 'settings', 'notifications', 'search']),
    entityId: z.string(),
    action: z.enum(['created', 'updated', 'deleted', 'reset', 'moved', 'paused', 'resumed']),
    detail: z.unknown(),
    /** For bots: what made the change, if not an ordinary save. */
    from: z.enum(['folder', 'restore', 'idea']).optional(),
    /** For bots: the idea that was accepted, if that made the change. */
    ideaId: z.string().optional(),
    /** For bots: where it lives. Missing in logs from before workspaces. */
    workspaceId: z.string().optional(),
  }),
])
export type AuditEvent = z.infer<typeof AuditEvent>

export type AuditRecord = { seq: number; runId: string | null; ts: string; event: AuditEvent }

export type Run = {
  id: string
  botId: string
  botName: string
  /** The run that handed off to this one. */
  parentRunId: string | null
  /** The test of the bot that this run is. */
  test: string | null
  /** How that test went. Null until it is over, and if it was cut off. */
  verdict: Verdict | null
  /** The finished run whose conversation this one goes on with. */
  continues: string | null
  /** Whether its conversation is kept, so that the user can go on with it. */
  hasConversation: boolean
  task: string
  status: RunStatus
  reason: string | null
  startedAt: string
  finishedAt: string | null
}

/** A fact a bot keeps between runs. */
export type Memory = { key: string; value: string; updatedAt: string }

export type VerifyResult = { ok: true; count: number } | { ok: false; seq: number; problem: string }

/** Live text that is shown while streaming but not audited; the finished text is. */
export type Delta = { kind: 'text'; text: string } | { kind: 'output'; toolUseId: string; text: string }

export type RunUpdate =
  | { type: 'record'; record: AuditRecord }
  | { type: 'delta'; runId: string; delta: Delta }
  | { type: 'run'; run: Run }
  | { type: 'chat'; chat: Chat }
  | { type: 'approval'; approval: Approval }
