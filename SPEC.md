# Spec: Mithril

Status: approved 2026-12-23 · Milestones 1 to 5 built, plus connections, more steps, command rules, and a CLI and MCP server

## Objective

A desktop app for building and running isolated AI bots. Each bot owns its workflow and its own
computer: a sandboxed Linux desktop with a browser, shell, and filesystem. Bots do not share state.
The only path between two bots is an explicit handoff.

User: one person, on Linux. Other platforms should not be ruled out, but get no work in v1.

### Decisions made

| Topic | Decision |
|---|---|
| Isolation | Hardened Docker container per bot, behind a `SandboxRuntime` interface so a microVM backend can be added |
| Bot kinds | `agent` (freeform: the LLM picks the steps) and `workflow` (a graph, including handoffs to other bots). Both are first-class |
| Approvals | Per-bot policy: `allow`, `ask`, or `deny` per capability |
| Agent engine | Strands Agents TS SDK |

### Assumptions (correct any that are wrong)

1. "OpenAPI AI providers" means OpenAI-compatible APIs (Azure, OpenRouter, Fireworks, custom base URL).
2. Single user, no accounts, no cloud backend, no telemetry leaving the machine.
3. Bots run only while the app is running. v1 triggers are manual and scheduled.
4. A bot's workspace persists between runs. "Reset computer" wipes it.

## Tech Stack

TypeScript (strict), pnpm, Electron 45, electron-vite 6, React, `@xyflow/react` 13 (builder),
`@modelcontextprotocol/client` 2.6, `react-markdown` with `remark-gfm`,
`@strands-agents/sdk` 1.29 (pinned exactly: its routing API is marked provisional), Zod 4,
`yaml`, Node's built-in `node:sqlite`, the `docker` CLI, noVNC (live desktop view), Vitest, Playwright.

## Architecture

```
Renderer (React, sandboxed, no Node)
   │ typed, Zod-validated IPC
Main process: bot store · vault · audit store · approvals · scheduler · MCP connections
   │ process messages                         │ docker CLI
Run worker (utilityProcess, one per run)      │
   Strands Agent or Graph + tools             │
   │ docker exec                              │
Bot container (--network none) ◄──────────────┘
   Xvfb + window manager + VNC · Chromium · shell · /workspace
   │ /run/mithril/egress.sock  (the only way out)
Egress proxy (host, one per bot): allowlist · secret injection · audit
```

The agent loop runs on the host, outside the container. A compromised sandbox therefore has no
access to the loop, the policy, the audit log, or provider keys.

### Sandbox

- Flags: `--network none --cap-drop ALL --security-opt no-new-privileges --read-only`, non-root,
  custom seccomp profile, CPU/memory/PID limits, tmpfs for `/tmp`, one named volume at `/workspace`.
- Never mounted: the Docker socket, host home, or any host path except the bot's own socket directory.
- Processes inside use a loopback forwarder to the egress socket. VNC also uses a Unix socket, so no
  ports are published.
- Tools: `shell`, `file_*`, `computer` (screenshot, click, type, key, scroll), `browser`
  (Playwright over CDP in the same visible Chromium), `save_artifact`, `improve`.

Validated in a spike: a container with these restrictions (default seccomp) cannot open direct
connections (`ENETUNREACH`), but reaches the host proxy through the mounted socket.

### Secrets

The LLM and the sandbox see only a placeholder such as `mst_7f3a…`, never the value.

1. Values are encrypted with Electron's async `safeStorage` API. If Linux has no keyring and Electron falls back
   to `basic_text`, Mithril refuses to store secrets instead of storing them weakly.
2. Each secret is bound to allowed hosts and granted to specific bots.
3. The bot uses the placeholder normally, e.g. `curl -H "Authorization: Bearer $GITHUB_TOKEN"`.
4. The egress proxy substitutes the real value only in request headers, and only for a bound host.
   A placeholder sent to any other host is blocked and audited.
5. Known secret values are redacted from responses, tool results, and logs.

TLS is intercepted (per-bot CA) only for hosts with a bound secret. Other allowed hosts are tunnelled,
and only host and byte counts are logged.

**Website logins:** the user takes control of the bot's desktop and signs in by hand. The session is kept
in that bot's browser profile, so the bot can use the signed-in account from then on. An automatic
`fill_secret` tool is deferred: a bot with shell access could read a password typed into its own browser.

### Egress policy

Default deny with a per-bot domain allowlist; unknown domains follow the bot's `network.newDomain`
policy. Private, loopback, and link-local addresses are always blocked after DNS resolution, so a bot
cannot reach the LAN or host services. Setting `network.newDomain: allow` opens
all public sites. Granting a bot a secret also allows the sites that secret is bound to.

### Providers and routing

- One provider form: preset (OpenAI, Azure, OpenRouter, Fireworks, custom), base URL, key, extra
  headers, Chat Completions or Responses, with a "Test connection" button.
- Mithril learns each model's abilities (tools, vision) and price from the provider when it says, and the user
  can enter a price. Saving a bot that uses `computer` with a model known not to read images is an error.
- Routing per bot: `single`, `fallback`, `classifier` (a cheap model picks), or `images` (a second model
  when the conversation has a screenshot). Workflow agent steps can name their own model.
- Per-run limits on steps, tokens, cost, and time.

### Bot definition

One Zod schema is the source of truth. The form, the YAML/JSON import, and the canvas all edit the
same document, so switching views loses nothing.

```yaml
schemaVersion: 1
name: release-notes
kind: workflow            # or: agent
model: { provider: OpenRouter, modelId: vendor/model-a }
routing: { strategy: fallback, others: [{ provider: Fireworks, modelId: vendor/model-b }] }
schedule: { type: times, at: "09:00", days: [1, 2, 3, 4, 5] }   # 0 is Sunday
sandbox: { memoryMb: 4096, cpus: 2 }
network: { allow: [api.github.com] }
secrets: [GITHUB_TOKEN]   # names only; values never appear in config
connections: [{ server: tracker, tools: [create_issue] }]   # tools: null means all of them
policy: { shell: allow, browser: allow, computer: deny, secrets.use: ask, network.newDomain: ask, mcp.use: ask }
commands: { only: [], never: ["*.env"] }   # narrows the shell policy
limits: { maxTurns: 60, maxTokens: 500000, maxMinutes: 30, maxCostUsd: 2 }
ideaVotes: 5   # votes before an idea of the bot is proposed; null turns ideas off
workflow:
  steps:
    - { id: fetch, type: agent, prompt: "Collect PRs merged since the last tag" }
    - { id: check, type: approval, message: "Publish these notes?" }
    - { id: publish, type: handoff, bot: publisher, task: "Publish: {{fetch.output}}" }
  edges:
    - { from: fetch, to: check }
    - { from: check, to: publish }
```

- **Step types:** `agent`, `shell`, `code` (TypeScript), `browser`, `http`, `mcp` (a connected tool), `condition`, `switch`, `loop`, `stop`, `approval`, `question`, `message`, `memory`,
  `wait`, `pick` (a value out of JSON), `file`, `handoff`.
- **Handoff:** the target bot runs in its own sandbox with its own secrets and policy. Only declared
  inputs and files cross, and both sides are audited. Handoff cycles are rejected at save time.
- **Conditions** use a small expression language, never `eval`.
- **Import is untrusted input:** it is validated, then shown as a review of requested domains, secrets,
  and `allow` policies. Nothing is granted until confirmed.

### Files

Uploads are copied into `/workspace/uploads`. Files the bot publishes with `save_artifact` appear in the
run's timeline. Files leave Mithril only when the user clicks Download. Paths and symlinks are resolved
inside the container, so they cannot lead to host files.

### Audit and tracing

- Append-only SQLite events: run, step, model call (model, tokens, cost, routing reason), tool call
  (arguments, result, duration), approval, secret use (name and host only), network request, file
  transfer, idea, vote and the user's decision about an idea, and config change.
- Each event stores the hash of the previous one; "Verify log" detects edits. This is tamper-evident,
  not tamper-proof: someone controlling the host account could rebuild the chain.
- Screenshots and large outputs are stored as content-addressed blobs.
- UI: run timeline with nested spans, per-step screenshots, filters, JSONL export.
- If an audit write fails, the run stops.

### Screens

Overview · Bots · Bot editor (Form / Canvas / YAML tabs) · Improvements (ideas from the bot) · Live run (desktop, transcript, approvals, stop,
take control) · Runs and audit · Connections · Secrets · Providers

## Commands

```
Dev:        pnpm dev
Build:      pnpm build
Typecheck:  pnpm typecheck
Lint:       pnpm lint
Unit:       pnpm test
Sandbox:    pnpm test:sandbox      # needs Docker
E2E:        pnpm test:e2e
Image:      pnpm sandbox:build
```

## Project Structure

```
src/shared/     Zod schemas, IPC contract, event types
src/main/       bots, vault, audit, approvals, scheduler, IPC handlers
src/worker/     Strands agent/graph compiler, tools, routing
src/egress/     proxy, allowlist, secret substitution
src/sandbox/    SandboxRuntime interface, Docker implementation
src/preload/    contextBridge API
src/cli/        the `mithril` command and its MCP server
src/renderer/   React UI
resources/      app icon (icon.png is rendered from icon.svg)
sandbox-image/  Dockerfile, seccomp profile, entrypoint
tests/          sandbox/ and e2e/ (unit tests sit beside source)
```

## Code Style

Named exports, no `any`, types inferred from Zod, validation at every process boundary, expected
failures returned as values.

```ts
export const SecretBinding = z.object({
  name: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
  hosts: z.array(Hostname).min(1),
})
export type SecretBinding = z.infer<typeof SecretBinding>

export function canInject(binding: SecretBinding, host: string): boolean {
  return binding.hosts.includes(host.toLowerCase())
}
```

## Testing Strategy

- **Unit:** schema, policy, routing, expression language, redaction, hash chain, graph compiler.
- **Sandbox (real Docker):** escape and egress attempts, cross-bot access, secret leakage, limits.
- **E2E (Playwright + Electron):** a mock OpenAI-compatible server makes runs deterministic and free.
- Security controls are written test-first. Each needs a test that fails when the control is removed.

## Boundaries

- **Always:** validate IPC and imports; audit before acting; keep `contextIsolation` and renderer
  `sandbox` on; run typecheck, lint, and tests before calling a task done.
- **Ask first:** new runtime dependencies, bot schema changes after v1, any loosening of sandbox flags.
- **Never:** put secret values in config, logs, prompts, container env, or process arguments; mount the
  Docker socket or host home; publish container ports; run bot commands on the host.

## Success Criteria

1. A new freeform bot can be created from the form and be running in under a minute, once the image is built.
2. The same bot round-trips Form → YAML → Canvas → Form without changes.
3. Two bots running at once cannot see each other's files, processes, or network.
4. A bot makes an authenticated API call while its secret value appears nowhere in the container's
   environment or filesystem, the model traffic, SQLite, or the logs (checked by searching for a canary value).
5. Requests to unlisted domains, the LAN, and `169.254.169.254` fail and are audited.
6. A bot completes a task in the visible browser, and the user can watch and take control.
7. When the primary provider returns errors, the run continues on the fallback and the timeline says why.
8. An `ask` action pauses the run, survives an app restart, and resumes on approval.
9. A workflow hands off to a second bot, and the audit log links both runs.
10. Editing any audit row makes "Verify log" fail and identify the row.

## Build Order

Each milestone ends in something runnable.

1. **Walking skeleton:** app shell, bot schema, one provider, Docker sandbox with shell, streamed run, audit events.
2. **Security core:** egress proxy, allowlist, vault, secret injection, policy and approvals.
3. **Computer:** desktop image, live view, `computer` and `browser` tools, uploads and artifacts.
4. **Builder:** form, YAML import/export with review, canvas, graph compiler, handoffs.
5. **Operations:** routing strategies, limits and cost, schedules, timeline UI, log verification.

### Milestone 1 notes

- `node:sqlite` replaced better-sqlite3 (no native rebuild), and the `docker` CLI replaced dockerode.
- Mithril runs `docker exec` itself instead of using Strands' `DockerSandbox`, because cancelling that
  kills only the host-side client and leaves the command running in the container.
- Strands' built-in tools must never be registered: without its sandbox feature they run on the host. Every
  tool goes through Mithril's own container exec, and a test checks which tools the model is offered.
- E2E tests attach over DevTools because Playwright's Electron launcher forces the insecure password store.
- Workspace volumes have no disk quota: Docker's default volume driver cannot enforce one. Later, use is measured instead.

### Milestone 2 notes

- **Approvals pause between steps.** The agent is snapshotted to SQLite and its worker exits; a decision
  starts a new worker from the snapshot. The same path handles an app restart, which also gets a new container.
- **A blocked request fails right away** instead of hanging until someone answers. The model is told what was
  blocked, the run pauses, and after approval the model retries. A half-finished script may therefore run twice.
- Approvals for sites and secrets last for the run; approvals for commands cover one exact call.
- Time spent waiting does not count toward the time limit. Token and step limits carry across pauses.
- Certificates come from the host's `openssl`. The per-run authority's key is deleted before the bot starts.
- Secrets must be single-line and at least 8 characters, and cannot be renamed.

Known limits:

- Only http on port 80 and https on port 443 work. WebSockets fail on sites with a bound secret.
- On other sites the proxy sees only the host name the bot asks for, so on a shared CDN a bot could reach a
  different site hosted by the same CDN.
- A bound site that returns a secret in a transformed form (hashed, or re-encoded) is not redacted.
- A wildcard secret binding covers one subdomain level for https (`a.example.com`, not `a.b.example.com`).
- The proxy runs in the main process, so a very chatty bot could make the UI less responsive.

### Milestone 3 notes

- **Chromium keeps its own sandbox.** `sandbox-image/seccomp.json` is Docker's default profile plus user, PID,
  and network namespaces and `chroot`. Mount, UTS, and IPC namespaces stay blocked. The cost is that bots can
  create user namespaces, which exposes more of the host kernel than Docker's default does.
- **No ports.** The screen travels over `docker exec` and Electron IPC. A small service in the container drives
  the browser through Playwright.
- **Two proxy sockets.** Browser traffic uses its own, where unlisted sites are blocked without asking.
  Opening a page asks first; `request_sites` asks for anything else the page needs. The user can also allow
  blocked sites from the computer panel.
- **Pages that reload themselves.** Some sites, such as yahoo.com, reload for as long as their ads are blocked.
  After three loads of one address in 30 seconds the browser refuses more, then shows the page with scripts off.
- Requests for several sites are answered on one card, and blocked sites reach the model as one note.
- `computer` is off by default because it needs a model that can read images. Mithril does not yet check
  whether the chosen model can.
- While the user has control, the bot finishes its current step and waits, and the time limit is paused.
- Uploads and saved files are limited to 200 MB each.

Known limits:

- A secret visible on screen will appear in screenshots; only text is redacted.
- Screenshots and saved files are kept indefinitely in the app's data folder.

### Milestone 4 notes

- **Workflows run one step at a time.** Each bot has one computer, so steps do not run in parallel. Every step has
  one way out, except conditions (`true`, `false`), switches (`is …` for each case, `other`), loops (`again`, `done`, `limit`)
  and approvals (`next`, `denied`). `stop` has none. Only a loop may lead backwards.
- **Mithril runs workflows itself** instead of using Strands' `Graph`, because steps such as approvals and
  handoffs belong to the main process. Each agent step is a fresh agent that sees only its prompt.
- **The audit log is the workflow's state.** A resumed run finds its place from the steps the log says are done.
- **Earlier output is data.** In commands it is passed as shell variables, so it cannot run as code. It could still
  mislead an agent step, like any other text.
- **Policies apply to steps too.** A command or request that needs approval runs again after it is given, so a
  script that was blocked halfway may run twice.
- **Handoffs** refer to bots by name, so names are unique and renaming a bot updates the workflows that use it. The
  calling run waits, keeps its computer, and gets the other bot's last answer. If that bot is busy or does not
  finish, the step fails.
- **Page content setting.** `network.pageContent: allow` lets the browser load anything from public sites, for pages
  that need many of them. It is off by default because a misled bot could use it to send data anywhere. It covers
  all browser traffic, including links the bot follows, but not addresses it opens directly.
- Imported files open as an unsaved draft with a summary of what the bot could do.

### Milestone 5 notes

- **Answer length.** OpenRouter reserves the price of the longest possible answer, so calls to it always carry a limit. Other servers only get one
  if the user sets it: some refuse the parameter, and small local models refuse numbers beyond their context.
- **Routing.** `fallback` and `classifier` use Strands' `ModelRouter`. `images` does not, because the router only
  chooses at the start and after failures, and a screenshot can appear at any time. A resumed run routes afresh.
- **Every model call is logged by the model itself**, before it is made, so the picking model's calls and retries
  are counted too.
- **Cost** uses the price at the time of the call and is an estimate: it ignores cache discounts. A cost limit needs
  a price for every model of the bot. It is checked before each call, so the last call can go over it. Bots that
  are handed work have their own limits.
- **Memory** is a list of named values per bot, for `memory` steps and the agent's `memory` tool. Known secret
  values are removed before saving. It can carry misleading text from one run to the next, like any
  other text a bot reads, so the user can see and delete it on the Memory tab. Deleting the bot deletes it.
- **Questions** use the approval system, so they survive a restart. **Waits** do not: closing the app stops the run.
- **Schedules** run while the app is running, with or without its window. The next times are saved, so a time missed while it was
  closed is noticed: it is skipped with a notification, or run once if the schedule says so. More than five minutes late counts
  as missed.
- **Failed runs** of a schedule or trigger can be tried again, but not ones that were stopped or reached a limit. A new
  try starts from the beginning, so what the bot already did may happen twice. Pausing the bot or changing the trigger cancels
  another try without a message. The failed run stays in the overview.
- **In the background,** closing the window hides it and leaves a tray icon. Starting Mithril again shows the window, which also
  works on desktops without a tray. Starting at login uses `~/.config/autostart`, as Electron has no support for it on Linux.

### Connections, code, and computer visits

- **MCP servers** are reached by web address, with no sign-in, an API key in any header, or OAuth in the user's own
  browser, which also covers SSO. Addresses must be https, except on this computer.
- **The main process makes every call.** Keys and tokens are encrypted like secrets, never reach a bot or its container,
  and are removed from tool answers and logs. Changing a connection's address or sign-in method forgets them.
- **Bots see only tools the user has loaded.** A tool the server adds later stays out until the tools are reloaded. Each
  bot is given connections, and optionally single tools; `mcp.use` decides whether calls ask first, and does by default.
- A sign-in that expires during a run fails the call with a message; a run never opens the browser to sign in.
- Sign-in comes back to `http://127.0.0.1:33418/callback`, which listens only while the user is signing in.
- **`code` steps** run in the bot's container with Node, under the `shell` policy and the same network rules as any
  command. Types are stripped, not checked. Earlier output arrives as data in `task` and `steps`.
- **Opening the computer** between runs is logged as a run without a bot, with the bot's usual memory, CPU, and network rules.
- **Bot text is shown as Markdown.** HTML in it stays text, pictures are never loaded, and links show their full
  address and ask before opening.

Known limits:

- Servers that run as a local command are not supported. They would have to run inside the bot's container.
- Calls to a connection do not pass the egress proxy, so a bot's site list does not limit them.

### Command rules

- `commands.only` and `commands.never` are checked by the main process before the shell policy, so neither the model nor an
  approval can get past them.
- `only` fails closed. Mithril reads the line like bash would, including `$(...)`, and refuses anything it might read
  differently: here-documents, backticks, arithmetic, `$'...'` and special expansions. Programs must be written as in the rule, so
  `./git` and `PATH=x git` are refused.
- `never` is a guard rail, not a wall. It looks through `sudo`, `xargs`, `find -exec`, `bash -c` and the like, but text
  matching cannot stop a bot that writes the name another way. The container stays the real boundary.
- Saving a file for the user, `file` steps that read, and `file://` pages count as `cat` of that file.
- In workflow steps the rules see the template, not the values, which bash never runs as code.
- `code` steps are refused when `only` is set, because code can start any program.

### Command line and MCP server

- **One set of operations.** `src/cli/operations.ts` defines each command once, and both the CLI and the MCP server are made from
  it. They call the same validated handlers as the window.
- **The app does the work.** It listens on `control.sock` in its data folder, readable only by the user. No port is opened, and
  the folder is never mounted into a container.
- **Any program running as the user can use it,** including approving requests. That is deliberate, and gives such a program little it did not have,
  since it could already read the same user's files. The log records `cli` or `mcp` for each change and decision, but this is what the
  program says of itself.
- **Not offered:** streaming the screen and opening links, which only make sense in a window. Dialogs for saving files are
  replaced by paths.
- The MCP server is written by hand, about 100 lines, to avoid another runtime dependency. A test drives it with the official client.
- The CLI runs from source with Node's type stripping, so files it imports cannot use syntax such as parameter properties.

### Workspaces, folders and history

- **A workspace scopes names.** Handoffs, secrets and connections are looked up through the bot's workspace, both when it is saved
  and when it runs, so a file pulled into one project cannot name another project's secret. Old databases get one workspace,
  with secrets and connections shared.
- **The database is what runs.** Files are compared with it and with what both were when they last agreed, so a change on one
  side goes to the other, and a change on both is a conflict. Files go through the same checks as any save.
- **Changes that add access wait.** `src/shared/review.ts` has one check per setting, and the compiler requires one for each new
  setting. In a workflow with approvals, any change to approvals, conditions, switches, loops or connections between steps waits.
- **The review setting is not in the folder,** so a commit cannot turn it off. A decision names the content it was made about and
  fails if the file has changed since.
- **Links are refused** and writing replaces the name rather than following it, because a repository can contain links to anywhere.
- **Mithril looks every 1.5 seconds** instead of using file events, which are lost when git replaces the folder. It waits until files
  have been still for a moment, so it does not read one that is half written.
- **Mithril never runs git,** so hooks and settings in a repository cannot run anything.
- **History comes from the audit log,** which already had every saved version.

Known limits:

- A change that adds no access applies without review by default, and can still misuse the access the bot has.
- Two people who link the same repository both run its schedules.
- Dragging steps on the canvas changes their positions in the file.

### Messages to the user

- Each workspace can send messages through a connection's tool or a web request. The settings stay on this computer, not in the
  linked folder, so a commit cannot redirect them.
- **The main process sends them**, so they do not pass the egress proxy. The site of a web request must be fixed, https (except
  on this computer) and, if a secret is used, one of that secret's sites. Redirects are not followed.
- Unlike in bots' requests, a secret may be part of the address, since webhooks work that way. Errors are redacted.
- Bot text is inserted once and escaped for JSON, addresses and headers, so it cannot change the request.
- Each message is logged before it is sent, with its text and destination. A failed one is tried once more after 15 seconds,
  so it can arrive twice. After that, a desktop notification says so, once until a message gets through.
- Requests of one run are gathered for three seconds. Failures that will be tried again, handed-off runs, and runs the user
  stopped are not reported.
- **Kinds:** `needs`, `failed`, `finished`, `message` and `idea`, each chosen in the settings. `idea` is told once for each
  `idea.proposed` that a vote publishes, so not again for later votes or after a restart, and again after a reopened idea is
  proposed anew. Saving a bot with fewer votes needed is the user's own doing and is not told. It carries no code: ideas are
  decided in Mithril, the CLI or MCP only.

### Answers from elsewhere

- Off by default, set for each workspace. The main process looks for answers itself, so no port is opened: every 20 seconds
  while a request is pending, and every 2 minutes once an hour has passed since the last one.
- **Each request has a random code** of 6 characters that works once, for 24 hours, and survives a restart. New settings make
  old codes useless. Codes are left out of the log.
- **Mithril reads its own messages back**, so they must never count as an answer. Codes are shown in brackets, before the
  request, and an answer needs the word directly before a code without brackets. A message that would still match is sent
  without codes. If both yes and no are found, no wins.
- **What is approved was shown in full.** Longer requests get no code.
- **No bot may be able to answer.** Answering is refused while any bot of any workspace, or a run that is still going, has a
  connection to the same server or a secret for the same site. This is checked when saving, when asking, and again before
  acting on an answer. All bots count, because one misled bot could approve another's request.
- Decisions are logged as made by a message.

Known limits:

- Mithril cannot tell who wrote an answer. Whoever can write there can approve.
- A bot could still get there in a way Mithril cannot see, such as a website sign-in in its browser, or a public topic whose
  address it was given.

### Triggers

- `trigger` in a bot is a `folder`, a `tool` of a connection, or a `web` address. The main process checks them; no port is opened.
- **A trigger can use only what its bot may use:** its connections, tools and secrets. It does not ask first, since the user set it
  up. Any change to a trigger in a bot file waits for review, and an import shows it.
- **Folders:** only ordinary files directly in it, without following links, hidden files or unfinished downloads. A file counts
  once it has stopped changing for 5 seconds. It is copied to `/workspace/uploads`; the folder is never mounted.
- **Web addresses** must be https and on the public internet, since a bot file may have chosen them. The address that was checked
  is the one connected to. Redirects are not followed.
- **What was seen is saved**, so a restart neither repeats nor misses anything. The first check only takes note of what is there.
  An entry stays saved until its run has ended and will not be tried again. At most 20 can wait, for a first or another try; more are
  left out, with a message.
- **Another try** of a file copies it again, so it needs the file to be there still. A newer version of the file takes its place.
- What a trigger finds is text from elsewhere and may try to mislead the bot, like anything else it reads. The bot's rules hold.

### Bot tests

- `tests` in a bot holds example tasks with expectations, so they follow the bot into its file and its history. They start only when the
  user or a program asks, so a change to them does not wait for review.
- **A test is an ordinary run** with the name of the test, under the same rules, limits and log. The approval steps are asked too.
- **Its computer and memories are its own,** named after the test's run, and deleted when it ends. This makes tests repeatable and leaves the
  bot's files alone. Bots it hands work to get theirs the same way.
- **The plain checks come first.** Only if they pass does the bot's main model compare the answer with what was expected. That call is part of
  the run: logged, and within its cost and token limits. It gets no tools, and anything but PASS counts as not passed.
- The answer that is checked can try to talk the model into passing it. A verdict is a hint for the user; nothing else depends on it.
- A run that fails, hits a limit or is refused an approval step without a way on for that does not pass. One that the user stops, or that is cut off when Mithril closes,
  has no verdict.
- Results belong to the settings a run had. They count for each version that differs only in its tests.
- Tests that wait for their turn are forgotten when Mithril closes.

### Spending, space and backups

- **Costs come from the log.** A partial index makes the sum for a month cheap enough to check before every model call. Months are local.
- **The monthly limit** is checked in the main process, at the same gate as the limit per run. Calls whose price is unknown cannot count. They
  are shown, not refused, because many local models have no price. Several runs at once can each finish one call beyond the limit.
- **Disk limits are measured, not enforced,** since Docker's default volume driver has no quotas. A separate container without a network
  measures once a minute. A bot can fill the disk faster than that, or hide files from it, so this guards against accidents.
- **Deleting stored files never touches the log.** A file goes only if nothing newer than the chosen age mentions the same contents.
- **A backup is a folder** with the database, copied with SQLite's own backup, the stored files, and one archive per computer. Bots choose what is
  in the archives, so they are only packed and unpacked in a container, never on the host.
- It is refused inside Mithril's own folder and inside a linked folder, where it could be committed by accident.
- **A restore is prepared next to the current data** and swapped in at the next start, before the database is opened. Each part can be repeated if it
  is cut off. Until the bots' files are back, no run starts.
- Schedules and triggers are paused after a restore. An older state would otherwise see everything since then as new.
- Whoever can give Mithril a backup decides what its bots are and may do, so restore only your own.

### Talking to runs, continuing them, and more for workflows

- **Messages wait in the log** until the next model call, where the gate hands them over. They become messages of the user, never part of a
  tool's result, so a web page cannot pass its text off as one. An agent that is done asks once more; after that, messages are refused.
- **A follow-up is a new run** that starts from the stored conversation, with the bot's settings of today. Conversations hold no pictures and no
  known secrets, are kept for the last 20 runs of a bot, and are not part of the hash chain.
- **Continuing reopens the same run.** `run.reopened` holds the step and the new settings, so the position still follows from the log alone.
  Limits count from there. Runs started by a handoff, tests and tried steps cannot be continued.
- **“Always allow” saves the narrowest rule that covers the request.** Commands are compared as written, whole, and in every part. Anything bash
  might read differently, substitutions and redirections to files are not offered. The gate reads the list live, but only where the policy says to ask.
- **Software** is a Docker image on top of the usual one, named after a hash of the package list. It is built outside the bot's limits and with
  network access, so names are checked strictly, npm install scripts are off and pip takes only wheels. Debian's packages do run their scripts, as root in
  the build container. Unused images are removed at start and every six hours.
- **Reference files are part of the bot's settings**, as text, not links to files on the user's computer. That way history, linked folders, export and
  tests all cover them. Those that are always included go into the system prompt after the instructions, and the length at which a conversation is
  summed up grows by their size. The others are written to the run's private folder on the host and mounted read-only at `/reference`, so a misled
  bot cannot change what later runs read. The prompt only lists them. Assistants that change a bot see `(unchanged)` in place of the texts, which is
  filled in again before the check, the diff and the save.
- **The log keeps each reference text once**, in the table `texts`, and its entries name it by SHA-256. The chain covers the hash, and checking the log
  also checks the texts. Reading an entry puts them back, so everything else sees whole settings.
- **Web search** happens in the main process. The key never reaches a worker, belongs to one service, and redirects are refused.
- **Summing up** starts at 50,000 tokens, or 60% of what the model takes if that is less. It is a logged model call with the purpose `summary`, which counts
  towards tokens and cost but not turns. The SDK's own summaries were not used, because they resend raw tool messages, which some providers refuse.
- **For each** has no end marker: a step in its body without a way on returns to the innermost `each` around it. Nothing outside may lead into a body.
- **Results of agents** are read from the log of the `give_result` call, not from the text of the answer.
- **A tried step** runs as a workflow of one step, with examples as its scope. The stored settings leave out the unfinished workflow.

- **Extra tries** (`retries`, `retryDelaySec`) are on every step that can go better a second time, so not on `pick` and `memory`. Each failed try but the last
  logs `step.retrying` with the number of failed tries, between the `step.started` and `step.finished` of the step. So a run that waits for an approval in its
  second try is still in its second try after a restart, and `step.finished` keeps meaning that the step is over. Continuing a run starts the count again.
- **An agent that tries again starts over** instead of going on with its conversation, which may be what went wrong. The user's messages it had read
  count as unread again. Its model calls stay in the log, so they count towards the limits.
- **Refusals are never tried again**, whether by a rule or by the user, also when a command, code or request failed after a site or secret was refused to it.
  One that only waited for the user's answer has `undecided` in the log, and counts only if the user said no. If they said yes while the command still ran, another try has access.
  Requests of the browser are the exception, since most pages are refused some ads, also while a later step runs. They have `fromBrowser` in the log.
- **An agent that fails** counts as refused if, during that try, the user said no to anything (or did not answer in time) or a rule refused one of its tool calls, which
  then has `refused` in the log. It may have failed for another reason, but a new try knows nothing of the refusal and could ask for the same again.
  Sites and secrets that a rule refuses without asking do not count, as an agent can go on without them and nobody would be asked again.
- **A handoff is not repeated** if the user stopped the other run, or if a refusal ended it or came in the step it was at. Closing Mithril also stops a run, but is not a refusal.
  If a refusal ended a step and its run, the `step.finished` that ended the other run has `final`, and so has that of the handoff if it ends its run too, so
  this holds through several handoffs.
- **After a crash, no waiting run goes on until the old containers are gone** and a restored backup is in place, whether its handoff was cut off or the user answered or stopped something
  meanwhile. A new try would otherwise share its files with them.
- **When only the process of an agent crashes,** its commands go on in the container for the same reason. So before the next try or the error path, the container is
  removed, and the next step that needs one gets a new one. The step is logged as over only then, so late requests count for the try that crashed. If the
  user has control, this waits until they hand the computer back. If the container cannot be removed, the run ends. An agent that fails in an orderly way keeps its container.
- **Ways out that are not connected** keep the old meaning: without `limit` a loop that gives up goes to `done`, and without `denied` a refused
  approval ends the run. So workflows from before these existed run as they did.
- **A choice is checked where it is decided,** in the main process, so the window, the CLI and answers from elsewhere follow the same rule.

### Bots that run unattended

- **A request can run out** (`limits.maxWaitHours`). The main process then decides it as `timeout`, on the same path as a no from the user. A bot that
  waits for another through a handoff is held up by its questions too, so the shortest limit up the chain counts. The limit is read from the current
  settings, so it can be set for a run that is already stuck.
- **At most `maxRunning` runs at once,** for bots that start by themselves. There is no queue of its own: a schedule stays due and a trigger keeps its
  news until there is room. Schedules go before triggers, and whoever is due longest goes first. Runs waiting for the user do not count, or unanswered
  requests would block every bot; when they go on, there can be more than the limit for a while. Handoffs are exempt, since the bot that
  waits for one would hold the place it needs. A schedule that is still waiting when Mithril closes counts as missed.
- **Allowing ahead** builds on “Always allow”: the same narrow rules, worked out from the settings and from earlier requests. What the user last
  refused is not offered. What ran out is.
- **A paused bot** is state of the app, not part of its settings, so a file or an older version cannot start it again.
- **Copies of saved files** go to `saveTo` on the host, written by the main process. The bot picks only the name: folders and leading dots are removed, and
  files are created exclusively, so nothing is replaced and no link is followed. A change to `saveTo` in a file waits for review. It cannot be the folder
  the bot's own trigger watches.

### Ideas from bots

- **A bot suggests changes to its own setup** with the `improve` tool, for agents and agent steps. An idea holds one change: `instructions` (add text, or
  replace an exact passage, also in the prompt of a named agent step), `site`, `software`, or `note` for what only the user can do. Nothing applies an
  idea but the user.
- **Votes are for runs, not calls.** The key is the idea and the first run of a conversation, so a pause, a restart or a follow-up cannot vote again. The
  suggesting run is the first vote. Suggesting the change of an open idea again is a vote for it. Each handoff is a run of
  the bot that receives the work, so several handoffs from one run are several votes. Tests and tried steps store nothing, nor do bots they hand work
  to, and their briefing lists no ideas. The run that began the handoffs decides this, as read from the log, so it also holds after a restart.
- **Status:** `collecting`, `proposed`, `accepted` or `denied`. An idea is proposed when its votes reach `ideaVotes`, which is checked with each vote and each time the bot is
  saved, by whatever saves it. It only goes back when the user reopens a denied idea. Only open ideas take votes, and a change the user denied cannot be suggested again.
- **The bot does not learn the numbers.** The briefing lists ids and titles, and neither it nor the tool says how many votes there are or are needed, since a
  model could work towards the number. Titles are quoted, as they can come from a web page.
- **A change is checked against the current settings,** not those the run began with, by the function that makes it (`applyChange`). Known secret values are
  removed first, and an idea is refused if checking it brings one back. Another bot's idea looks like one that does not exist.
- **Nothing in an idea is hidden:** control characters, private use characters and known ones that are invisible or reorder text are refused. U+200C, U+200D and U+FE0F stay
  allowed, since emoji and several languages need them. So does everything in a passage to replace, which has to be copied exactly. Changes that do the same count as one, whatever the spelling of a Python package.
- **Limits:** 3 new ideas for each run, counted like votes, and 30 open ideas for each bot. The briefing lists up to 30 open and 30 denied ones.
- **The user decides** with `ideas:list`, `ideas:accept`, `ideas:deny` and `ideas:reopen` (`src/main/ideas.ts`), from the window, the CLI or MCP. Bots cannot
  reach these: the `improve` tool only suggests and votes, and the control socket is never mounted into a container.
- **Accepting** is for proposed ideas. Only the user in the window (`by: user`) can also accept one that is still collecting votes; the CLI and MCP are refused. It applies the change to the bot's current settings with `applyChange`, runs the checks of any save, and saves
  a version with `from: idea` and the idea's id, which `bots:restore` can undo. Linked folders follow. Runs that already started keep their settings.
- **Stale decisions are refused.** `ideas:list` gives each bot's `seen`: the log number of its last save, which every save makes larger. Accepting needs it,
  and does nothing if the bot was saved since. After the checks, which can wait, one transaction checks again that the idea can still be accepted and `seen`
  still current, then saves, marks the idea and logs it. So two accepts apply once, and the second is told the idea was already accepted.
- **Nothing is saved** if the change no longer fits the current settings, such as a passage to replace that is gone, or if the checks fail. The idea stays
  proposed. If the bot already has what the idea asks for, the idea is accepted without a new version.
- **Accept with edits:** for `instructions`, the user's `text` takes the place of the bot's, and is checked like an idea's. Other kinds take no edits.
- **The window previews what accepting does** with the same functions (`editedChange`, `applyChange`), as a diff of the saved settings, next to the change word for
  word as plain text and the `reviewReasons`. It asks for the settings after `seen`, so `seen` never stands for newer settings than those shown. Accept is off
  while the bot has unsaved edits, except for a note, and when the change no longer fits.
- **The overview** lists proposed ideas of all bots, and a row opens that idea in the bot's Improvements tab.
- **A note** is accepted by marking it done. It changes no settings, so `seen` is required but not compared.
- **Denying** is for open ideas, with an optional reason of one line, up to 500 characters and nothing hidden. The briefing quotes it next to the title.
  **Reopening** a denied idea deletes its votes and reason, and it collects votes from none.
- Ideas belong to the bot and are deleted with it. The log keeps `idea.suggested`, `idea.voted`, `idea.proposed`, and the user's `idea.accepted`
  (with the change as made and the version saved), `idea.denied` (with the reason) and `idea.reopened`. Each decision records `by`: `user`, `cli` or `mcp`.

### Build chat

- **The assistant only proposes.** It runs in the same kind of worker process as a bot, but with no container and five tools of its own: propose a
  plan, propose a bot, read a bot, read its latest run, and list models. Saving is a separate request that only the window can make.
- **The plan step is enforced by the main process**, not just asked for in the prompt. A new bot is refused until the latest plan is approved. Changes to an
  existing bot skip it, since the user sees a diff and the same reasons for review as with linked folders.
- **Drafts are checked like any save**, and the assistant is told what is wrong. What gets saved is read back from the log, so it is what the user saw.
- **Chats are in the audit log**, with the chat's id in place of a run's. Plans, approvals and drafts are known by the number of their log entry, because
  some models use tool call ids twice. The `chats` table holds only the assistant's side of the conversation and how much of the log it has heard.
- **It reads the same guide as other assistants** (`bot guide`), which comes from the README, so there is one text to keep right.
- **The CLI and MCP server have no chat.** Assistants there use `bot save`.

## Risks

| Risk | Mitigation |
|---|---|
| Docker shares the host kernel | Hardened flags now; microVM backend behind `SandboxRuntime` later |
| Bots can create user namespaces, for Chromium's sandbox | Other namespace types stay blocked; a microVM backend would remove the risk |
| Web pages can prompt-inject a bot | Assume it happens: egress, secret, and export controls sit outside the LLM |
| A misled bot can store misleading memories that affect later runs | Memory grants no access; policies still apply; the user can change and delete entries |
| A misled bot can suggest a harmful change to itself, and later runs can vote for it | Votes grant nothing: an idea never changes the bot by itself, and a note never can. Voters see only the title, so votes do not vouch for the change, and the user must be shown all of it before accepting. Accepting is refused if the bot changed after the user looked |
| A connected tool's description or answer can mislead a bot | Calls ask first by default; tools are chosen per bot; other policies still apply |
| A bot can leak data to a domain it is allowed to use | Narrow allowlists and audit; cannot be fully prevented |
| Someone who can change a linked folder can change its bots | Added access waits for review; a workspace can review everything |
| A run's log or a bot's text can mislead the build chat | It cannot save anything; the user reviews access and changes first |
| An allowed command can run a file the bot changed | Said in the README; commands ask again unless they are exactly the same |
| Clients that pin certificates or need UDP will fail | Documented; such hosts work only without secret injection, and UDP is unsupported |
| Strands API changes | Exact pin, and all use confined to `src/worker` |

## Out of Scope for v1

MicroVM backend, macOS/Windows, installers and auto-update, multi-user, bot marketplace, webhook
triggers, running while the app is closed.
