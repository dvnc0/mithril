import { expect, test } from 'vitest'
import { commandProblem, CommandRules, readProblem } from './commands.ts'

const rules = (input: { only?: string[]; never?: string[] }) => CommandRules.parse(input)
const git = rules({ only: ['git', 'cd'] })
const noEnv = rules({ never: ['*.env', 'rm', 'git push'] })

test.each([
  'git status', 'cd repo && git log --oneline | git shortlog', 'git commit -m "fix; rm -rf / && done"', "git log --format='%h | %s'",
  'git show $(git rev-parse HEAD)', 'git status 2>&1', 'git diff > /workspace/a.diff', 'git log "${BRANCH}"', 'git status # rm x', '"g"it status',
  'git \\\n  status',
])('a bot limited to git may run: %s', (command) => {
  expect(commandProblem(git, command)).toBeNull()
})

test.each([
  'ls', 'git status; ls', 'git status\nls', 'git status & ls', 'git log | sh', 'git log $(ls)', 'git log "$(ls)"', 'git log `ls`', 'git log "`ls`"',
  'git <(ls)', 'gitk', './git status', '/tmp/git status', 'PATH=/tmp git status', 'env git status', '$X status', 'git(){ ls; }; git', '{ ls; }', '> file', '',
  // Text that a careless reader would take for one quoted argument.
  "git status # '\nls #'", "git log $'\\'' ; ls ; '", "git log \"${x#'\"'}\" ; ls #'", "git log <<EOF\ngit '\nEOF\nls #'", "git log $((git '))\nls #'",
  'git log "unclosed', "git log 'unclosed", 'git log $(git status', '(ls)', 'git log && (cd x; ls)', 'if true; then ls; fi',
])('a bot limited to git may not run: %j', (command) => {
  expect(commandProblem(git, command)).toMatch(/may only run these commands: git, cd/)
})

test.each([
  'cat .env', 'cat ./config/.env', 'cat < .env', 'cat .env 2>/dev/null', 'cat ".env"', "cat '.e'nv", 'cp .env x', 'echo $(cat .env)', 'cat "`cat .env`"',
  'cat x.env y', 'rm x', 'ls; rm x', '/bin/rm x', 'sudo -n rm x', 'find . | xargs -0 rm', 'find . -exec rm {} +', 'timeout 5 rm x', 'A=1 rm x',
  'if true; then rm x; fi', `bash -c 'rm x'`, `bash -c "cd a && cat .env"`, 'eval rm x', '{ rm x; }', 'r\\\nm x', 'git push', 'git push origin main', 'cat <<EOF\n$(rm x)\nEOF',
])('banned: %j', (command) => {
  expect(commandProblem(noEnv, command)).toMatch(/has blocked commands matching/)
})

test.each(['cat .envrc', 'git pull', 'git pushy', 'echo rm', 'ls farm', 'git commit -m "rm the push"', 'npm run env', 'cat environment.txt'])('not banned: %s', (command) => {
  expect(commandProblem(noEnv, command)).toBeNull()
})

test('a ban wins over the list of allowed commands, and no rules allow everything', () => {
  const both = rules({ only: ['git'], never: ['git push'] })
  expect(commandProblem(both, 'git pull')).toBeNull()
  expect(commandProblem(both, 'git push')).toMatch(/blocked/)
  expect(commandProblem(rules({}), 'anything; at `all`')).toBeNull()
})

test('files cannot be handed out when reading them is banned', () => {
  expect(readProblem(noEnv, '/workspace/.env')).toMatch(/covers reading/)
  expect(readProblem(noEnv, '/workspace/report.pdf')).toBeNull()
})

test('long hostile input is checked quickly', () => {
  const slow = rules({ never: ['*a*a*a*a*a*b'], only: ['x'] })
  const started = performance.now()
  commandProblem(slow, 'a'.repeat(100_000))
  commandProblem(slow, '$('.repeat(50_000))
  commandProblem(slow, 'eval '.repeat(3_000))
  expect(performance.now() - started).toBeLessThan(2_000)
})
