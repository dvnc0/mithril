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

Each bot has a shell, a web browser, and a desktop you can watch and take over while it runs. Mouse and
keyboard control is off by default; turn it on in the bot's settings if its model can read images.

Checks: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:sandbox` (Docker), `pnpm test:e2e` (opens windows).
