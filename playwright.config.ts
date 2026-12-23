import { defineConfig } from '@playwright/test'

export default defineConfig({ testDir: 'tests/e2e', timeout: 45_000, workers: 2, fullyParallel: true, expect: { timeout: 10_000 } })
