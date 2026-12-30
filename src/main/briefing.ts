import type { BotConfig } from '../shared/bot.ts'
import { isOpen, type Idea } from '../shared/ideas.ts'
import type { Approval } from '../shared/policy.ts'
import { hasSoftware, softwareList } from '../shared/software.ts'

const MAX_LISTED = 30

/** Tells the model what it can reach and what the user has decided so far in this run. */
export function writeBriefing(
  config: BotConfig, secrets: { name: string; hosts: string[] }[], approvals: Approval[], newComputer: boolean, memories: string[] = [],
  /** The bot's ideas for its own setup, and the workflow step it works on. Null if it may not suggest any. */
  improving: { ideas: (Pick<Idea, 'id' | 'title' | 'status'> & Partial<Pick<Idea, 'denyReason'>>)[]; stepId: string | null } | null = null,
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
  // How many votes there are or are needed stays out of this, or the bot could work towards the number.
  if (improving) {
    const open = improving.ideas.filter(isOpen).slice(-MAX_LISTED)
    const denied = improving.ideas.filter(({ status }) => status === 'denied').slice(-MAX_LISTED)
    lines.push('If something about your setup held you back in this run, tell the user with the improve tool. First look for an idea below that matches, and vote for it only if its change would really have helped in this run. Suggest a new one only if none matches.')
    if (improving.stepId !== null) lines.push(`You work on the step ${improving.stepId} of a workflow. An idea can change the prompt of that step, or the instructions that all agent steps share.`)
    if (open.length > 0) lines.push(`Open ideas: ${open.map(({ id, title }) => `${id} ${JSON.stringify(title)}`).join(', ')}.`)
    const deniedOne = ({ title, denyReason }: (typeof denied)[number]) => `${JSON.stringify(title)}${denyReason ? ` (the user said: ${JSON.stringify(denyReason)})` : ''}`
    if (denied.length > 0) lines.push(`The user turned these ideas down, so do not suggest them again: ${denied.map(deniedOne).join(', ')}.`)
  }
  if (newComputer) lines.push('Your computer restarted during this run: /tmp was cleared and background processes ended. /workspace is intact.')
  return lines.map((line) => `- ${line}`).join('\n')
}
