import { FileCode } from 'lucide-react'
import type { ReactNode } from 'react'

export function SessionAside({ children }: { children: ReactNode }) {
  return (
    <aside aria-label="Session details" className="hidden w-72 shrink-0 flex-col gap-6 overflow-y-auto border-l p-4 text-sm xl:flex">
      {children}
    </aside>
  )
}

export function SessionChangesSection({ children }: { children?: ReactNode }) {
  return (
    <section aria-label="Changed files" className="flex flex-col gap-2">
      <h2 className="font-medium">Changed files</h2>
      {children ?? <p className="text-muted-foreground">Nothing yet.</p>}
    </section>
  )
}

type ChangedFile = { path: string; added: number | null; removed: number | null; untracked?: boolean }
const fileRow = 'flex w-full items-center gap-2'

export function SessionChangedFileList({ files, onReview }: { files: ChangedFile[]; onReview?: (path: string) => void }) {
  if (!files.length) return <p className="text-muted-foreground">Nothing yet.</p>
  return (
    <ul className="flex flex-col gap-1">
      {files.map((file) => {
        const row = <>
          <FileCode className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate font-mono text-xs">{file.path.split('/').pop()}</span>
          {file.untracked && <span className="shrink-0 text-xs text-live">New</span>}
          {file.added !== null && file.removed !== null && <span className="shrink-0 font-mono text-xs">
            <span className="text-live">+{file.added}</span> <span className="text-destructive">-{file.removed}</span>
          </span>}
        </>
        return <li key={file.path} title={file.path}>
          {onReview
            ? <button type="button" className={`${fileRow} cursor-pointer rounded-md px-1.5 py-1 text-left hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-ring`} aria-label={`Review ${file.path}`} onClick={() => onReview(file.path)}>{row}</button>
            : <span className={fileRow}>{row}</span>}
        </li>
      })}
    </ul>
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

export function SessionDetailsSection({ children }: { children: ReactNode }) {
  return (
    <section aria-label="Details" className="flex flex-col gap-2">
      <h2 className="font-medium">Details</h2>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs">{children}</dl>
    </section>
  )
}
