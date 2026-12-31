<img src="resources/icon.svg" width="88" alt="" />

# Mithril

A desktop app for building AI bots that each work alone, on a computer of their own.

Every bot gets a sandboxed Linux desktop with a shell, a web browser and its own files. Bots share nothing: one can
only pass work to another through a handoff you set up. You decide what each bot may do, it asks before going
further, and everything it does is logged.

![Building a workflow](docs/builder.png)

- [Getting started](#getting-started)
- [Workspaces](#workspaces)
- [Building with chat](#building-with-chat)
- [Agents and workflows](#agents-and-workflows)
- [Workflow steps](#workflow-steps)
- [Bot settings](#bot-settings)
- [Providers and models](#providers-and-models)
- [Secrets](#secrets)
- [Connections (MCP)](#connections-mcp)
- [Running a bot](#running-a-bot)
- [Command line and AI assistants](#command-line-and-ai-assistants)
- [Bots as YAML](#bots-as-yaml)
- [Bots in a git repository](#bots-in-a-git-repository)
- [Safety](#safety)
- [Development](#development)
- [License](#license)

## Getting started

Mithril is built for Linux. You need:

- Node 24 or later, and pnpm
- Docker
- `openssl`
- a system keyring, such as GNOME Keyring or KWallet. Without one, Mithril will not store keys or secrets

```
pnpm install
pnpm sandbox:build   # builds the bots' computer, about 1.2 GB
pnpm dev
```

Build the sandbox again whenever `sandbox-image/` changes. The app also has a button for it.

Then, in the app:

1. **Add a provider** on the Providers page, with its API key.
2. **Create a bot** with **New**. Give it a name, choose a model, and write its instructions.
   Or describe what you want under [**Build with chat**](#building-with-chat).
3. **Give it a task** on the Run tab and press **Start run**, or Ctrl+Enter.

## Workspaces

A workspace holds the bots of one project. Switch between them at the top of the sidebar.

- Bots hand work only to bots in the same workspace, and names only have to be unique inside it.
- A secret or connection belongs to one workspace or to all. If both exist under one name, a workspace's bots use its own.
- A workspace can keep its bots in a folder, can pause all its schedules and triggers, and can send you [messages](#messages-away-from-your-computer).

Providers are shared by all workspaces. To move a bot, use **Move to…** in its settings. Bots that hand work to each other
move together.

## Building with chat

Describe what you want, and an assistant plans and drafts the bot or workflow with you:

1. **It asks** what it needs to know, and shows a **plan**.
2. **You approve the plan**, or write what should be different. A new bot is only drafted after you approve.
3. **You review the draft**: what the bot may reach and do, and all its settings. Then create it, or edit it first.

It can also change a bot you have, like "make the digest shorter" or "find out why the last run failed". You see every changed
line, and a warning if the bot gets more access.

The assistant sees your bots, their latest runs, and the names of your secrets and connections, but never a secret's value. It
cannot save, run or delete anything. Do not write passwords in the chat; add them on the Secrets page. Choose its model under the
message box. It needs one that can use tools, and capable models plan better. What chats cost counts towards your monthly limit.

## Agents and workflows

| | Agent | Workflow |
|---|---|---|
| How it works | You describe a task and the AI works out the steps | It follows steps you draw |
| Good for | Open-ended work, such as research or fixing something | Work that should go the same way every time |
| Uses AI | Throughout | Only in its Agent steps, if it has any |

You can edit a bot as a form (Settings), as a diagram (Steps, for workflows) or as text (YAML). All three show the same
bot. Switching a bot between agent and workflow keeps its steps.

## Workflow steps

Click a step to add it below the selected one, or drag it onto the canvas. Drag between the dots to connect steps.

| Group | Step | What it does |
|---|---|---|
| Bots | Agent | The AI works on a prompt, using the bot's computer. It can have its own model, and hand over named results |
| | Handoff | Gives work, and files if you like, to another bot and waits for its answer |
| Actions | Command | Runs a shell command |
| | TypeScript | Runs your code with Node 24 |
| | Browser | Opens or reads a page, clicks, types, presses a key, or takes a picture |
| | API request | Calls an API, with a query, headers and a body. Can take one value from a JSON answer |
| | Connected tool | Calls a tool from one of your [connections](#connections-mcp) |
| | File | Reads or writes a file, or saves it for you to download |
| Flow | Condition | Goes one of two ways |
| | Switch | Goes one of several ways, depending on a value |
| | Loop | Goes back and repeats until something is true, up to a limit you set |
| | For each | Does steps for every item of a list, one after another |
| | Wait | Pauses, for up to a day |
| | Stop | Ends the run, as completed or failed, with a message |
| You | Approval | Asks you before continuing |
| | Question | Asks you something and uses your answer. Can give you choices to pick from |
| | Message | Shows you a result, with a desktop notification if you like |
| Data | Pick a value | Takes one value out of JSON |
| | Memory | Keeps a fact for later runs, looks one up, or forgets it |

Steps run one at a time. If a step fails, the run stops, unless you do one of these:

- Drag from the yellow dot on its side to another step. The run goes there if the step fails, and `{{fetch.error}}` says why.
- Turn on **Continue even if this fails**, for command, code, browser, API and connected tool steps.

**Extra tries** let a step try again, up to 5 times, before any of that happens. Agent, handoff, command, TypeScript, browser, API request,
connected tool and file steps have them, with a wait of 5 seconds in between unless you choose another. They are off by default, because every
try does the whole step again: **a step that posts or sends something can do it twice**. In a file, they are `retries: 2` and `retryDelaySec: 30`.

- An agent starts over with only its prompt, and hears again what you told it meanwhile. Every try counts towards the limits of the run, and
  reaching a limit still ends the run.
- If the process of an agent crashes, the workflow goes on with a restarted computer, so that nothing it left running gets in the way. Files in
  `/workspace` stay.
- What you or the bot's permissions refuse is not tried again, also when a bot you handed work to was refused something and failed for it.
  If a step needs your approval each time, so does every try. A site or secret you allow while the step is still running does not count as refused.
- An agent that fails is not tried again if you said no to anything during that try, or if a rule kept it from using a tool. Sites that a
  rule blocks do not count, since an agent can often do without them. Neither do blocked parts of a web page that is open.
- Any other failure is tried again, also an API answer like 400 or 404, or a handoff that was cut off because Mithril was closed.
- An API request that worked is not sent again when the value to take from its answer is missing.
- The waiting does not count towards the time limit. Continuing a run that ended gives the step all its tries again.

**Switch** compares a value with its cases, ignoring capital letters, and goes the way of the one that matches. **anything else** is for
all other values. In a file, the connection of a case is `when: "is billing"`, and the last one `when: other`.

**A loop that gives up** goes on at **done**, as if its condition were met. Connect **if it gives up** (`when: limit`) to go elsewhere instead.

**Saying no** to an approval ends the run, unless you connect **if you say no** (`when: denied`). That way is also taken when nobody answers in
time, and `{{approval.output}}` is then `nobody answered` instead of `denied`.

**Stop** ends the whole run, also in the middle of a For each. Use it as failed after an error path, or a run that handled an error counts as
completed. A run that a Stop step ended cannot be continued.

**For each** takes a JSON list, or text with one item per line. Connect **each item** to the first step to do for every item,
which finds it in `{{each.item}}` and its number in `{{each.index}}`. Those steps return by themselves when they run out. Then
**done** goes on, where `{{each.output}}` is a list of what the last step gave for each item. It does up to 50 items unless you
choose another limit, up to 500.

**Results** of an agent step are values it must hand over, such as a number called `price`. Later steps use them by name,
like `{{agent.price}}`. A list works well with For each. The step fails if the agent does not give them after two reminders.

**Try this step** does the selected step by itself, saved or not, with examples you can change. They are filled in from the
latest run. The step really happens, on the bot's own computer.

### Using earlier results

Click a value under **Insert** to put it in the field you are editing.

| Where | How it looks |
|---|---|
| Most fields | `{{task}}`, `{{fetch.output}}`, `{{secrets.GITHUB_TOKEN}}` |
| Conditions and loops | `count.output > 3 and not (call.status == 404)` |
| TypeScript | `task`, `steps.fetch.output`, `process.env.GITHUB_TOKEN` |

`task` is what you typed when starting the run. Every step has an `output`; commands also have an `exitCode`, and API
requests a `status`. In TypeScript, write `steps['sum-up'].output` for a name with a hyphen. Conditions can use `==`, `!=`, `<`, `<=`, `>`, `>=`, `contains`, `and`, `or`, `not` and brackets.

A TypeScript step passes on whatever it returns:

```ts
const items = JSON.parse(steps.fetch.output)
return items.filter((item: { open: boolean }) => item.open).length
```

Types are removed, not checked. Use `await import('node:fs/promises')` for modules, and the same
for Node packages you added under **Software**.

## Bot settings

**Access.** Each kind of action can be allowed, blocked, or set to ask you first.

| Setting | Starts as | Notes |
|---|---|---|
| Allowed sites | none | One per line. `*.example.com` includes subdomains |
| Other sites | Ask | Allowing this opens every public site |
| Let web pages load content from any public site | Off | For pages that need many other sites. A misled bot could use it to send data anywhere |
| Shell commands | Allow | Also covers TypeScript steps. They run only in the bot's own computer |
| Web browser | Allow | |
| Web search | Ask | Needs a [search service](#web-search) |
| Mouse and keyboard | Block | Needs a model that can read images |
| Using a secret | Ask | You also choose which secrets the bot has |
| Using a connected tool | Ask | You also choose which connections and tools the bot has |

**Command rules.** Under Shell commands, **Limit which commands** narrows what a bot may run:

| List | What it does | Example |
|---|---|---|
| Only these commands | Nothing else runs, including TypeScript steps | `git`, `cd` |
| Never these commands | These are refused, even if the first list has them | `*.env`, `git push` |

A rule covers the command and whatever follows it, so `git` covers `git status`. `*` stands for any text, so `*.env` covers
`cat .env` and `cp config/.env x`. Every part of a line is checked, including what is inside `$(...)`. These rules apply
before Allow or Ask, and in workflow steps they look at the command as you wrote it, not at the values filled in.

The first list is strict: a line that is too complex to check is refused. The second only stops the usual ways. A bot that
may run Python can still open a file whose name you banned, so keep files a bot must not read off its computer. Neither list
covers a terminal that the bot opens with the mouse and keyboard, and allowing a program allows all it can do: `git`, for
example, can run other programs through its settings.

**Allowed without asking.** When a bot asks for something, **Always allow** saves it here, so it is not asked again:

| Request | What is saved |
|---|---|
| A site | The site, under Allowed sites |
| A command | That exact command. Other options or files are asked again. In a workflow, the command as you wrote it |
| A secret | Its name. It still only goes to the sites you set for it |
| A connected tool | The tool, whatever the bot fills in |
| Web search | Sets Web search to Allow |

Commands that write to a file, use `$(...)` or are hard to read can only be approved once. So can TypeScript, the browser, the
mouse and keyboard, and approval steps. What you block stays blocked. Allowing a command that runs a file, such as `npm test`,
allows whatever the bot puts in that file.

**Reference files.** Texts for the bot to know, such as API docs. Add files in Settings, or with
`mithril bot add-files "My bot" --files docs/api.md --use lookup`. They are part of the bot, so its YAML, its history and backups include
them. For each file, choose how the bot uses it:

| | Always included (`always`) | Looked up when needed (`lookup`) |
|---|---|---|
| How it works | Every model call sends the whole text | The file is in `/reference` on the bot's computer, where the bot searches it |
| Good for | Short files that matter in every run | Long files, or ones needed now and then |
| Costs tokens | In every call, also towards the limits per run | Only for the parts the bot reads |
| Limit | 200,000 characters together, about 50,000 tokens, and half of what the model can read | 1,000,000 characters, together with the other files |

- Only text works: Markdown, plain text, JSON, YAML, code and so on. Convert PDFs first.
- Looking things up needs shell commands. If they ask first, so does each search. If only certain commands are allowed, include some like
  `grep`, `sed` and `cat`. Shell and TypeScript steps of a workflow can read `/reference` too.
- The bot cannot change these files, and gets them anew in each run.
- The log keeps the texts. Do not put passwords or keys in them; use [Secrets](#secrets).
- To give a bot a file for one task only, attach it to the run instead.

**Ideas from the bot.** When something about its setup holds a bot back, it can suggest one change: other instructions, a site, software,
or a note for anything else, such as a missing secret. In a workflow, a change can be for the prompt of one agent step. Later runs vote for an
idea if it would have helped them too. An idea is proposed once enough runs voted for it: 5, unless you set another number from 1 to 100.
The run that suggests an idea is the first vote.

- Nothing changes by itself: you decide, on the bot's **Improvements** tab. The Overview page lists the proposed ideas of all bots, and leads to them.
  Each idea shows the whole change, what it would change in the settings, any access it adds, and the runs that voted for it.
- To get a message when an idea is proposed, choose **A bot suggests an improvement** under [Messages away from your computer](#messages-away-from-your-computer).
- From the command line, use `mithril idea list`, `idea accept`, `idea deny` and `idea reopen`, or ask an assistant.
- **Accept** makes the change to the bot's settings as they are now, so what you changed since the idea came up stays. It saves a new
  version, marked "from an idea" in the History tab, so restoring the version before it undoes the change. Runs that already started
  keep the settings they began with.
- `idea accept` needs the bot's `seen` from `idea list`. If the bot changed after you looked, nothing happens, and you are asked to look again.
  Nothing happens either if the change no longer fits, such as when the passage it would replace is gone, or if the bot would not work with it.
- To accept an idea for instructions with your own words, choose **Edit the text**, or give them with `--text`. Other kinds are accepted as they are.
- If the bot already has what an idea asks for, accepting it saves no version. A note has **Mark as done** instead.
- While the bot's settings have unsaved changes, save or discard those before you accept an idea.
- **Deny** works on any open idea, with a reason of one line if you like. Later runs are told not to suggest it again, along with your reason.
- **Reopen** lets a denied idea collect votes again, starting from none.
- In the window, you can also accept an idea that is still collecting votes. The command line and assistants can accept only a proposed one.
- Each idea is decided once. The log keeps who decided: you in the window, the command line,
  or an assistant.
- A run counts once for each idea, also after a pause or when you go on with its conversation. Tests and tried steps do not count,
  nor do bots they hand work to.
- Each handoff is a run of the bot that receives the work. If a bot hands work to another three times, that one can vote for the same idea three times.
- A run can suggest 3 new ideas, and a bot can have 30 open ones.
- If you ask for fewer votes, ideas that already have enough are proposed at once. Asking for more takes none back.
- To turn this off, clear **Let the bot suggest improvements to its own setup**, or write `ideaVotes: null` in YAML.

**Computer.** Memory (2048 MB at first), CPUs (2) and disk (20 GB). Disk use is measured once a minute, and a run stops when it is over.

**Software.** Packages from Debian, Python (pip) and Node (npm) that the bot's computer comes with, such as `ffmpeg`, `pandas` or
`cheerio`. They are installed before the next run, which takes a few minutes the first time. Install scripts of Node packages
do not run, and Python packages have to be ready-made. A bot can also install things by itself with `pip` or `npm`, if it
may reach their sites; those stay with its files.

**Limits per run.** A run stops at 40 agent turns, 500,000 tokens or 30 minutes unless you change them. You can add a cost
limit, which needs a known price for every model the bot uses. Time spent waiting for you does not count. For a limit on all bots
together, see [Spending](#spending).

**Wait for an answer** says how many hours a bot waits when it asks for something. After that it counts as refused: an agent goes on without
it, and an approval or question step ends the run. You get a notification. Time counts while Mithril is closed too. Leave it blank and the bot
waits until you answer, and starts nothing else meanwhile, so set this for bots with a schedule or trigger.

**Longest answer** limits each single answer of a model. OpenRouter refuses a call when your balance could not pay for the longest
possible answer, so Mithril asks it for at most 16,000 tokens unless you choose otherwise. If you still see "maximum cost exceeds
your available credits", set a lower number or add credits. If answers get cut off, set a higher one; the run says so. Other providers
get no such limit unless you set one.

**Folder for files.** Choose a folder, and every file the bot saves is copied there too (`saveTo` in YAML). Nothing in it is replaced: a second
`report.md` becomes `report (2).md`. The bot cannot see the folder. If the folder is missing, you are told, and the file is still in Mithril.
Tests do not copy anything.

**Schedule.** Run every so many minutes, or at a time on chosen days. Mithril has to be running, so turn on **Keep running
when the window is closed** in Preferences, and **Start when I log in** if you like. A run that was missed, because Mithril was
closed or the bot was busy, is skipped unless you choose to run it late. A failed run can be tried again up to three times,
after 1, 5 and 15 minutes. You get a notification when a scheduled run fails for good.

**Trigger.** Start the bot when there is something new, with one run for each new thing:

- **A file arrives in a folder.** Files that are added or changed count, but not those in subfolders. The bot gets a copy and
  cannot change the folder.
- **A connection or web address has something new.** Mithril checks it every few minutes, 5 at first. Start a run whenever the
  answer changes, or for each new entry of a list, such as each new GitHub issue. For the list, say where it is in the answer,
  like `data.items`, and which field tells entries apart, like `id`.

`{{new}}` in the task stands for the file's path or the new entry. **Check now** shows what a saved trigger finds. If the bot is
busy, up to 20 new things wait. What arrives while Mithril is closed is handled when it starts again; what arrives while the
workspace is paused is not. A failed run can be tried again like one on a schedule, and other new things may go first meanwhile.
If a bot changes what it watches, it can start itself over and over, so set a cost limit.

**Allow ahead of time** appears once a bot has a schedule or trigger. It lists what the bot would probably stop to ask for, going by its
settings and by what it asked in earlier runs, so that you can allow it while you are there. Each entry is as narrow as **Always allow**. It cannot
foresee everything, so do a run or two by hand first. Approval and question steps always wait for you.

**Pause bot**, under its name, stops a bot from starting by itself and keeps its schedule and trigger. What came while it was paused is not
made up for. This is not part of the bot's YAML.

**Duplicate** makes another bot with the same settings, and an empty computer and memory. A copy with a schedule or trigger starts out paused.

**Most bots at once**, in Preferences, is 4 unless you change it. When that many are running, bots with a schedule or trigger wait for
their turn, which does not count as a missed run. Runs you start yourself, tests and handoffs start anyway. Runs that wait for you do not count.

**Reset computer** deletes everything on the bot's computer. Otherwise its files and website sign-ins stay between runs.

## Providers and models

Mithril works with any service that speaks the OpenAI API. There are presets for OpenRouter, OpenAI, Azure OpenAI,
Fireworks and Ollama on your own computer, or you can enter another address. Both Chat Completions and Responses are
supported.

A bot can use several models:

| Option | What happens |
|---|---|
| Always use the model above | One model does everything |
| Switch to another model if it fails | The others are tried in order |
| Let a small model pick the best one for each task | It chooses using your notes on what each is good for |
| Switch to another model for screenshots | Lets a model that cannot read images do the rest |

Costs are estimates. If a provider does not give a model's price, you can enter it yourself.

## Secrets

Add a secret on the Secrets page with the sites that may receive it, then choose which bots may use it. The bot sees
only a stand-in, as an environment variable:

```
curl -H "Authorization: Bearer $GITHUB_TOKEN" https://api.github.com/user
```

Mithril swaps in the real value as the request leaves, only in its headers and only for the sites you listed.

To use a website that needs a login, open the bot's computer and sign in yourself. The bot stays signed in.

## Connections (MCP)

Connect MCP servers to give bots more tools. Enter the server's address and how to sign in:

- **No sign-in**
- **API key**, in whichever header the server expects
- **Sign in with your browser**, for OAuth and SSO. If the server asks you to register an app first, use the redirect
  address `http://127.0.0.1:33418/callback`

Then choose the connection in a bot's settings, with all its tools or only some. Bots see only the tools listed on the
Connections page, so if the server adds more, reload the list.

Servers that run as a local command are not supported yet. A bot's allowed sites do not limit its connected tools.

### Web search

At the bottom of the Connections page, choose Brave Search or Tavily, which need an API key, or your own SearXNG server with
JSON answers turned on. Every bot can then search, unless you block it, and asks first unless you allow it. Bots get titles,
addresses and short texts. Opening a result still follows the bot's list of sites. What a bot searches for goes to the service.

## Running a bot

![A finished run](docs/run.png)

- **Attach files** to a task; the bot finds them in `/workspace/uploads`.
- **Watch the screen** as it works. **Enlarge** makes it bigger, and **Take control** pauses the bot while you use its
  mouse and keyboard.
- **See everything at once** on the Overview page: what needs you, which improvements bots suggest, what is running, what starts next, and what went
  wrong in the last week, in all workspaces.
- **Answer requests** as they come up. A run waiting for you survives closing the app. **Always allow** also stops the bot from
  asking for the same thing again.
- **Tell the bot something** while it works, like "skip that site". It reads this before its next step. In a workflow, this
  works while an Agent step is running.
- **Follow up** on a finished run of an agent, like "now make it shorter". This starts a new run that remembers the earlier one, but
  not its pictures. The last 20 conversations of each bot are kept.
- **Continue from the step that ended it** when a workflow did not complete. Fix and save the bot first if you need to: the run
  goes on with the new settings and keeps its earlier results. It gets its full limits again.
- **Download** files the bot saves for you.
- **Open computer** uses the bot's computer between runs, to sign in to a site or look around. While you have control you
  can open its browser, its files or a terminal.

When a conversation gets long, the bot sums up its older part, so that each step stays quick and affordable. Your task and your
messages are kept word for word. The log keeps everything.

### Testing a bot

The Tests tab keeps example tasks with what should come of them, to run again after you change the bot. **Make a test of it**
turns a finished run into one. A test can check:

- texts the answer must or must not say
- files the bot must save
- what a good answer is like, in your own words. The bot's main model compares the answer with that, which costs one more call
  and can be wrong now and then

A test without any of these passes if the bot finishes its task.

**A test really does its task.** It uses the bot's models, secrets, connections and sites, so a bot that posts something will post
it. It asks you like any run would. Only its computer and memory are new and empty, and are deleted afterwards. The same goes for
bots it hands work to. Tests run one after another, and the bot can do nothing else meanwhile. They send no
[messages](#messages-away-from-your-computer), except when they need you.

The History tab shows how many tests passed for each version of the bot. `mithril bot test "Issue digest"` runs them from the command
line, so an AI assistant can change a bot and check its work.

The Memory tab shows what the bot remembers between runs, and lets you add, change and delete it. The History tab shows what each save of
the bot changed, and can restore an earlier version.

Run history has every run, with its commands, model calls, costs, network requests and your decisions. **Export log**
saves one run, and **Verify log** checks that no entry has been changed.

## Spending

The Spending page shows what your bots cost each month, by bot and by model. **Limit per month** covers all bots together. Mithril
tells you at 80% and at 100%. At the limit, running bots stop before their next model call and new agent runs do not start,
until the next month or until you raise it.

The costs come from the prices that providers list, or that you enter, so your bill can differ a little. **Calls to a model without a
known price do not count.** The page says how many there were. Calls that are already under way at the limit are finished, so
the total can end slightly above it.

## Space and backups

Both are in Preferences.

**Space** shows what screenshots, saved files, the log and the bots' computers take. You can have screenshots and saved files deleted
after a while. The log keeps its entries and only loses the pictures and files. By default everything is kept.

**Backup** copies everything into a new folder: bots, memory, run history, settings, stored files, and the files on the bots' computers.
For regular backups, let a timer such as cron run `mithril backup create ~/backups`; Mithril has to be running. It never deletes
old backups.

- Keep backups private. They are not encrypted, and hold what your bots did and any website sign-ins on their computers.
- Secrets and API keys inside stay encrypted with this computer's keyring. On another computer, enter them again.

**Restore a backup** replaces everything. Schedules and triggers are then paused in every workspace, so that nothing runs by surprise. The
database and stored files that were replaced stay in `~/.config/mithril/before-restore` until the next restore, but the files on the
bots' computers do not.

## Messages away from your computer

Mithril can tell you when a bot needs an answer, a run fails or finishes, or a bot suggests an improvement. Set this up for each
workspace, on its page:

- **A connection:** pick one of its tools, such as Slack's "send message", and fill in the channel and the text.
- **A web request:** for ntfy, Discord, a Slack webhook or your own service. For ntfy, the address of your topic is enough.

`{{message}}` stands for the text. **Send a test** checks that it arrives. If part of the address is private, save that part on
the Secrets page and write `{{secrets.NAME}}` in its place.

**A bot suggests an improvement** is off until you choose it. You get one message when an idea gets enough votes, with the bot,
the title, why it would help and the number of votes. More votes do not send another, but an idea you reopened sends a new one
when it is proposed again. Lowering the number of votes yourself sends none. Decide in Mithril or with `mithril idea`: these
messages have no code, so they cannot be answered from there.

The messages hold what bots ask for, their answers and their errors, so send them somewhere only you can read. Mithril has to
be running to send them.

**Answering from there** is off until you turn it on under **Let me answer from there**. You choose a tool or an address that
reads the latest messages of the same place. Each request then comes with a code:

- `yes K7QF2M` or `no K7QF2M` decides it. Several codes can follow one yes or no.
- `answer K7QF2M use the blue one` replies to a question. If it lists choices, only one of them counts.

Mithril looks about every 20 seconds while a bot waits, and less often after an hour. **Read answers now** looks right away and
shows what it finds. A code works once, for a day.

Anyone who can write there can approve what your bots ask for, so use a private place. Mithril turns answering off while any
bot has a connection or secret for the same site, but it cannot know every way a bot might get there: do not give bots the
address or another sign-in. Requests that are too long to show in full can only be answered in Mithril.

## Command line and AI assistants

Everything you can do in the window, you can do with the `mithril` command, and so can an AI assistant such as Claude Code.
The app has to be open; `mithril app start` opens it, once you have run `pnpm build`.

```
ln -s "$PWD/src/cli/index.ts" ~/.local/bin/mithril   # makes the command available

mithril help
mithril bot save digest.yaml
mithril run start "Issue digest" --wait-sec 300
mithril approval list
```

The app's Help page has these steps with the right paths filled in.

To let Claude Code build and run bots through MCP:

```
claude mcp add --scope user mithril -- mithril mcp
```

Then ask it for what you want, such as "build a Mithril bot that sums up my open issues every morning, and test it".

- Changes appear in the window right away, and the log says which were made by a command or an assistant.
- Values of secrets and API keys are read from a file, or piped in with `-`, so they stay out of chats and command history:
  `mithril secret save GITHUB_TOKEN --hosts api.github.com --value-file -`
- An assistant can also approve what a bot asks for, and change what a bot may do. To keep those decisions to yourself, have
  your assistant ask before it uses `approval_decide`, `idea_accept`, `idea_deny`, `idea_reopen`, `run_allow_site`, `bot_save`,
  `folder_resolve`, `workspace_save` and `notify_set`. In Claude Code, add `mcp__mithril__approval_decide` and the others to
  `permissions.ask` in its settings.
- Only your own user account can reach the app this way. Bots cannot.

## Bots as YAML

Export a bot from its YAML tab and bring one in with **Import**, which also reads JSON. Before you create an imported bot,
Mithril shows what it could reach and do. Files never contain secret values.

```yaml
schemaVersion: 1
name: Issue digest
kind: workflow
instructions: Be brief.
model: { provider: OpenRouter, modelId: vendor/model }
sandbox: { memoryMb: 2048, cpus: 2 }
limits: { maxTurns: 40, maxTokens: 500000, maxMinutes: 30 }
network: { allow: [api.github.com] }
secrets: [GITHUB_TOKEN]
policy: { shell: allow, network.newDomain: ask, secrets.use: ask }
commands: { only: [], never: ["*.env"] }
ideaVotes: 5 # null: the bot may not suggest improvements
schedule: { type: times, at: "09:00", days: [1, 2, 3, 4, 5] } # 0 is Sunday
tests:
  - { name: Short, judge: "At most five lines, and every issue has a link", avoids: ["I cannot"] }
workflow:
  steps:
    - id: fetch
      type: http
      url: https://api.github.com/issues
      headers: { Authorization: "Bearer {{secrets.GITHUB_TOKEN}}" }
    - { id: any, type: condition, if: 'fetch.output != "[]"' }
    - { id: sum-up, type: agent, prompt: "Sum up these issues: {{fetch.output}}" }
    - { id: show, type: message, text: "{{sum-up.output}}", notify: true }
  edges:
    - { from: fetch, to: any }
    - { from: any, to: sum-up, when: "true" }
    - { from: sum-up, to: show }
```

`provider` is the name of a provider in your copy of Mithril. Reference files go under `files`, each with a `name`, its `text`, and `use: lookup` if the bot
should look it up when needed.

## Bots in a git repository

Link a workspace to a folder, such as `my-repo/bots`, with the button next to the workspace switcher or with
`mithril workspace save Personal --folder my-repo/bots`. Each bot is then a YAML file in it, and changes go both ways:

- Saving a bot updates its file. Your comments stay, and so do settings you left out.
- Editing a file, pulling, or switching branches updates the bot within a few seconds.
- Mithril never runs git. Commit, pull and push with your usual tools.

A change waits for you if it would give a bot more access: new sites, secrets, connections, models or handoffs, looser
rules or limits, another schedule or trigger, or different approval steps. Other changes, such as new instructions or a new command in
a step, apply right away. **If you do not trust everyone who can change the files, set the workspace to always wait for
you.** New bots always wait.

| What happened | What Mithril does |
|---|---|
| The file is broken or has merge conflicts | The bot keeps its last good settings, and you see the error |
| Both the bot and the file changed | You see the differences and choose one |
| The file is gone, for example on another branch | The bot stays, with its memory and computer |
| A provider, secret or connection is missing here | The change waits and says what to add |
| You delete a bot in Mithril | Its file is deleted too, unless the file has changes Mithril has not used |

Only `.yaml` and `.yml` files directly in the folder count, and links are refused. A file needs just `name` and `model`.
`mithril folder status` shows what is waiting, and `mithril folder resolve` settles it.

## Safety

- Each bot runs in a locked-down Docker container with no direct network. Its traffic goes through Mithril, which checks
  every site and blocks your local network.
- The AI loop, your keys and the log stay outside the container.
- Your files are never shared with a bot, apart from those you attach or add as reference files.
- Known secret values are removed from logs and from what the AI sees.

Some risks remain. A web page or a tool's answer can mislead a bot, and a bot can send what it knows to any site it is
allowed to use, so keep those lists short. Secrets visible on screen appear in screenshots. Containers share your
computer's kernel, so they isolate less strongly than a virtual machine.

[SPEC.md](SPEC.md) has the full design, its reasons and the known limits.

## Development

| Command | What it does |
|---|---|
| `pnpm dev` | Runs the app and reloads it as you edit |
| `pnpm build` | Builds into `out/` |
| `pnpm typecheck`, `pnpm lint` | Check the code |
| `pnpm test` | Unit tests |
| `pnpm test:sandbox` | Tests in real containers; needs Docker |
| `pnpm test:e2e` | Tests the whole app with a stand-in AI; needs Docker and opens windows |
| `pnpm sandbox:build` | Builds the bots' computer |

The app is Electron, React and TypeScript, with [Strands Agents](https://strandsagents.com) running the AI loop. Its data
is in `~/.config/mithril`.

## License

Mithril is in the public domain under the [Unlicense](LICENSE): use it however you like, with no warranty.

The exception is `sandbox-image/seccomp.json`, which is adapted from Docker's default profile and stays under the
[Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0). It adds the namespace and `chroot` calls that
Chromium's sandbox needs.
