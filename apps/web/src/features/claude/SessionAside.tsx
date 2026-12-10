import type { ReactNode } from 'react'

export function SessionAside({ children }: { children: ReactNode }) {
  return (
    <aside aria-label="Session details" className="hidden w-72 shrink-0 flex-col gap-6 overflow-y-auto border-l p-4 text-sm xl:flex">
      {children}
    </aside>
  )
}

export function SessionUsageSection({ children }: { children: ReactNode }) {
  return (
    <section aria-label="Usage" className="flex flex-col gap-2">
      <h2 className="font-medium">Usage</h2>
      {children}
    </section>
  )
}
