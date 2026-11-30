import type { SVGProps } from 'react'

const glyphs = {
  subagents: 'M8 4h8v6H8z M12 10v4m-7 0h14M5 14v3m14-3v3 M2 17h6v4H2zm14 0h6v4h-6z',
  skills: 'M3 5h6l3 2 3-2h6v14h-6l-3 2-3-2H3z M12 7v14 M6 9h3m6 0h3',
  mcps: 'M8 3v5m8-5v5M5 8h14v4l-4 4H9l-4-4z M12 16v5',
  approvals: 'M3 11l4-7h10l4 7v9H3z M3 13h5l2 3h4l2-3h5 M9 9l2 2 4-4',
  autopilot: 'M3 15l18-12-5 18-5-7z M11 14l6-7',
  notes: 'M4 3h16v13l-5 5H4z M14 21v-6h6 M8 8h8m-8 4h5',
  tools: 'M4 19l9-10-1-4 4-2v4h4l1-2 1 4-4 4-3-1-9 10z',
  terminal: 'M3 4h18v16H3z M6 9l3 3-3 3m6 1h5 M3 7h18',
  services: 'M3 4h18v6H3zm0 10h18v6H3z M6 7h2m-2 10h2m7-10h3m-3 10h3',
  files: 'M3 8l5-4h5l2 3h6v13H3z M3 10h18',
  browser: 'M3 4h18v16H3z M3 9h18m-15-2h1m2 0h1m1 10 5-5m-5 0h5v5',
  vault: 'M3 4h18v16H3z M8 4v16 M12 9h4l2 3-2 3h-4l-2-3z',
  network: 'M9 3h6v5H9z M12 8v5m-8 0h16M4 13v4m8-4v4m8-4v4 M2 17h4v4H2zm8 0h4v4h-4zm8 0h4v4h-4z',
  pc: 'M2 4h16v12H2z M7 20h6m-3-4v4 M17 10h5v11h-5z',
  storage: 'M5 17l-3-3 2-5 4-1 3-5 6 1 2 5 3 2-1 5-3 1z M7 13h9',
  members: 'M6 4h5l2 3-2 3H6L4 7z M2 20v-4l4-3h6l4 3v4z M16 4l4 2v3l-3 2m1 3 4 3v3',
  server: 'M3 3h18v18H3z M6 13h3l2-6 3 10 2-5h2',
  pricing: 'M3 4h7l11 11-7 7L3 11z M7 7h1m4 8 4-4',
  home: 'm3 10 8-7h2l8 7v10h-6v-6H9v6H3z',
  search: 'M15 5H8L4 9v5l4 4h6l4-4V9z M16 16l5 5 M8 10h5',
  projects: 'M3 7V5h7l3 3h7v11H3V7z M7 12h5m-5 3h9',
  tasks: 'M10 5h11M10 12h8M10 19h11M3 5l1 1 3-3M3 12l1 1 3-3M3 19l1 1 3-3',
  sessions: 'M3 4h18v13H9l-5 4v-4H3z M7 8l3 3-3 3m6-1h4',
  usage: 'M3 18V6m0 12h18 M6 14l4-5 4 3 6-7',
  panel: 'M3 4h18v16H3z M9 4v16 M5.5 8h1m-1 3h1',
  back: 'm10 5-7 7 7 7 M4 12h13l4-4',
  refresh: 'M4 10V6l4-3h7l5 5m0-5v5h-5 M20 14v4l-4 3H9l-5-5m0 5v-5h5',
  setup: 'M3 7h8m5 0h5M3 17h3m5 0h10 M11 4h5v6h-5z M6 14h5v6H6z',
} as const

export type DesktopSection = keyof typeof glyphs

export function DesktopIcon({ name, ...props }: SVGProps<SVGSVGElement> & { name: keyof typeof glyphs }) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}><path d={glyphs[name]} /></svg>
}
