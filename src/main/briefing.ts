import type { BotConfig } from '../shared/bot.ts'
import type { Approval } from '../shared/policy.ts'
import { hasSoftware, softwareList } from '../shared/software.ts'

/** Tells the model what it can reach and what the user has decided so far in this run. */
export function writeBriefing(
  config: BotConfig, secrets: { name: string; hosts: string[] }[], approvals: Approval[], newComputer: boolean, memories: string[] = [],
): string {
  const lines: string[] = []
  const { allow } = config.network
  if (allow.length > 0) lines.push(`Sites you may reach: ${allow.join(', ')}.`)
  lines.push(
    {
      allow: 'You may reach any public website.',
      ask: 'Reaching any other site pauses the run to ask the user.',
      deny: 'All other sites are blocked.',
    }[config.policy['network.newDomain']],
  )
  if (config.policy.browser !== 'deny' && config.policy['network.pageContent'] === 'deny') {
    lines.push('In the browser, parts of a page that come from unlisted sites are blocked without asking. If a page needs them, use request_sites.')
  }
  if (hasSoftware(config.sandbox.software)) lines.push(`Besides the usual tools, your computer has: ${softwareList(config.sandbox.software).join(', ')}.`)
  lines.push('Network access works through a proxy that is already configured, for http on port 80 and https on port 443 only.')
  const { only, never } = config.commands
  if (config.policy.shell !== 'deny' && only.length > 0) {
    lines.push(`The only shell commands you may run are: ${only.join(', ')}. Every part of a command line has to be one of these. Keep command lines plain, without here-documents or backticks.`)
  }
  if (never.length > 0) lines.push(`The user has blocked shell commands that match: ${never.join(', ')}. A * stands for any text.`)
  for (const { name, hosts } of secrets) {
    lines.push(
      `Secret ${name}: the environment variable $${name} holds a stand-in. Put it in a request header (or curl --user) to ${hosts.join(', ')} over https, and the real value is filled in on the way out. It does not work anywhere else.`,
    )
  }
  for (const { subject, status } of approvals.toReversed()) {
    if (subject.kind === 'tool' || subject.kind === 'step' || subject.kind === 'question' || (status !== 'approved' && status !== 'denied')) continue
    const what = subject.kind === 'network' ? `access to ${subject.host}` : `using ${subject.name} with ${subject.host}`
    lines.push(`The user ${status} ${what}.`)
  }
  // Quoted, because an earlier run may have named a memory after something it read on a web page.
  if (memories.length > 0) lines.push(`Memories you can recall: ${memories.slice(0, 100).map((key) => JSON.stringify(key)).join(', ')}.`)
  if (newComputer) lines.push('Your computer restarted during this run: /tmp was cleared and background processes ended. /workspace is intact.')
  return lines.map((line) => `- ${line}`).join('\n')
}
