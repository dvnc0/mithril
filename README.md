# Mithril

Build and run isolated AI bots, each with its own sandboxed computer. See [SPEC.md](SPEC.md) for the design.

Needs Node 24+, pnpm, Docker, `openssl`, and a system keyring (GNOME Keyring or KWallet).

```
pnpm install
pnpm sandbox:build   # once, or use the button in the app
pnpm dev
```

Checks: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:sandbox` (Docker), `pnpm test:e2e` (opens windows).
