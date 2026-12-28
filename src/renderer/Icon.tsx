import type { StepType } from '../shared/workflow.ts'

const PATHS = {
  agent: 'M12 3v4M8 7h8a3 3 0 0 1 3 3v6a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3v-6a3 3 0 0 1 3-3zM9 12v2M15 12v2',
  handoff: 'M4 12h14M13 7l5 5-5 5M4 6v12',
  shell: 'M5 7l5 5-5 5M12 18h7',
  code: 'M8 7l-5 5 5 5M16 7l5 5-5 5M14 4l-4 16',
  browser: 'M4 5h16v14H4zM4 9h16M7 7h.01M10 7h.01',
  http: 'M4 8h13M13 4l4 4-4 4M20 16H7M11 12l-4 4 4 4',
  mcp: 'M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4',
  file: 'M7 3h7l4 4v14H7zM14 3v4h4',
  condition: 'M12 3v5M12 8l-6 6v7M12 8l6 6v7',
  switch: 'M12 3v5M12 8L5 14v7M12 8v13M12 8l7 6v7',
  stop: 'M8 3h8l5 5v8l-5 5H8l-5-5V8zM9 9h6v6H9z',
  loop: 'M4 11a7 7 0 0 1 12-4l3 3M19 5v5h-5M20 13a7 7 0 0 1-12 4l-3-3M5 19v-5h5',
  each: 'M4 6h.01M4 12h.01M4 18h.01M8 6h12M8 12h12M8 18h12',
  wait: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM12 8v4l3 2',
  approval: 'M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6zM9 12l2 2 4-4',
  question: 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16zM10 10a2 2 0 1 1 3 1.700c-.6.4-1 .8-1 1.500M12 16h.01',
  message: 'M4 5h16v11H9l-5 4z',
  pick: 'M8 4H6v6l-2 2 2 2v6h2M16 4h2v6l2 2-2 2v6h-2M12 12h.01',
  memory: 'M7 3h10v18l-5-4-5 4z',
  overview: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  history: 'M4 6h16M4 12h16M4 18h10',
  secrets: 'M8 12a4 4 0 1 0 0 .01M12 12h9M18 12v4',
  providers: 'M12 3l9 5-9 5-9-5zM3 13l9 5 9-5',
  computer: 'M3 4h18v12H3zM8 20h8M12 16v4',
  spending: 'M12 3v18M16 7.500c0-1.700-1.800-2.500-4-2.500s-4 1-4 3 1.500 2.800 4 3.500 4 1.500 4 3.500-1.800 3-4 3-4-.8-4-2.500',
  help: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM9.500 9.500a2.500 2.500 0 1 1 3.700 2.200c-.8.500-1.200 1-1.200 1.800M12 17h.01',
  settings: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4',
  expand: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
} as const satisfies Record<StepType, string> & Record<string, string>

export type IconName = keyof typeof PATHS

export const Icon = ({ name }: { name: IconName }) => (
  <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
    <path d={PATHS[name]} />
  </svg>
)
