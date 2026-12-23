# Mithril

Build and run isolated AI bots, each with its own sandboxed computer. See [SPEC.md](SPEC.md) for the design.

Needs Node 24+, pnpm, Docker, `openssl`, and a system keyring (GNOME Keyring or KWallet).

```
pnpm install
pnpm sandbox:build   # once, and again when sandbox-image/ changes; about 1.2 GB. The app also has a button for this
pnpm dev
```

A bot is either an **agent**, which works out its own steps, or a **workflow**, which follows steps you draw.
Edit it as a form, on a canvas, or as YAML; all three show the same bot. Import a bot file from the sidebar and
export one from the YAML tab.

Workflow steps can run commands or TypeScript on the bot's computer, drive its browser, call APIs and connected tools,
ask you questions, and more.

Add MCP servers on the Connections page, with no sign-in, an API key, or a sign-in in your browser. Then choose in each
bot's settings which of their tools it may use.

Each bot has a shell, a web browser, and a desktop you can watch and take over while it runs, or open yourself between
runs to sign in to a site or look around. Mouse and
keyboard control is off by default; turn it on in the bot's settings if its model can read images.

Under Settings, a bot can use several models (switch when one fails, let a small model pick, or use another for
screenshots), run on a schedule while Mithril is open, and stop at a cost limit. Bots keep facts between runs; see
them on the Memory tab.

Checks: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:sandbox` (Docker), `pnpm test:e2e` (opens windows).
