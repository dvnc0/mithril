import { z } from 'zod'

// These names end up in a Dockerfile, so nothing that a shell or Docker could read differently is let through.
const Apt = z.string().trim().regex(/^[a-z0-9][a-z0-9+.-]{0,99}$/, 'Debian packages look like ffmpeg or libreoffice-calc')
const Pip = z.string().trim().regex(/^[A-Za-z0-9][\w.-]{0,99}(\[[\w,-]{1,100}\])?(==[\w.+!-]{1,50})?$/, 'Python packages look like pandas or pandas==2.3.1')
const Npm = z.string().trim().regex(/^(@[a-z0-9][\w.-]{0,99}\/)?[a-z0-9][\w.-]{0,99}(@[\w.+-]{1,50})?$/, 'Node packages look like sharp, @scope/name or sharp@1.2.3')

/** Software a bot's computer comes with, on top of what every bot has. */
export const Software = z.strictObject({
  apt: z.array(Apt).max(100).default([]),
  pip: z.array(Pip).max(100).default([]),
  npm: z.array(Npm).max(100).default([]),
})
export type Software = z.infer<typeof Software>
export const NO_SOFTWARE: Software = { apt: [], pip: [], npm: [] }

export const softwareList = ({ apt, pip, npm }: Software): string[] => [...apt, ...pip.map((name) => `${name} (Python)`), ...npm.map((name) => `${name} (Node)`)]
export const hasSoftware = (software: Software) => softwareList(software).length > 0
