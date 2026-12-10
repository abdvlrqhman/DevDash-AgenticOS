import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { NativeSelect } from '@/components/app/native-select'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Spinner } from '@/components/ui/spinner'
import { ErrorAlert } from '../auth/LoginPage'
import { projectSessionsQuery } from '../claude/data'
import { SessionChangedFileList, SessionChangesSection } from '../claude/SessionAside'
import { sharedModelChangesQuery } from './data'

export function SharedModelChanges({ id, project }: { id: string; project: string }) {
  const [sessionId, setSessionId] = useState('')
  const [file, setFile] = useState<string>()
  const sessions = useQuery({ ...projectSessionsQuery(project), refetchInterval: 15_000, retry: false })
  const worktrees = sessions.isSuccess ? sessions.data.sessions.filter((session) => session.worktree) : []
  const workspace = worktrees.find((session) => session.id === sessionId)
  const changes = useQuery({ ...sharedModelChangesQuery(id, workspace?.id), refetchInterval: 15_000 })
  const showFile = workspace?.id === (sessionId || undefined) ? file : undefined

  return (
    <SessionChangesSection>
      {worktrees.length > 0 ? (
        <NativeSelect aria-label="Workspace to review" value={workspace?.id ?? ''} onChange={(event) => {
          setFile(undefined)
          setSessionId(event.target.value)
        }}>
          <option value="">Project checkout</option>
          {worktrees.map(session => <option key={session.id} value={session.id}>{session.title ?? 'New session'}</option>)}
        </NativeSelect>
      ) : <p className="text-xs text-muted-foreground">Project checkout</p>}
      {changes.isPending ? <p className="flex items-center gap-2 text-muted-foreground"><Spinner />Loading changes…</p>
        : changes.error ? <ErrorAlert error={changes.error} />
        : <SessionChangedFileList files={changes.data.files} onReview={setFile} />}
      {changes.data?.truncated && <p className="text-xs text-muted-foreground">Showing the first 200 changed files.</p>}
      {showFile && !changes.error && <FileDiff id={id} sessionId={workspace?.id} file={showFile} onClose={() => setFile(undefined)} />}
    </SessionChangesSection>
  )
}

function FileDiff({ id, sessionId, file, onClose }: { id: string; sessionId?: string; file: string; onClose: () => void }) {
  const diff = useQuery({ ...sharedModelChangesQuery(id, sessionId, file), gcTime: 0 })
  return (
    <Sheet open onOpenChange={(open) => { if (!open) onClose() }}>
      <SheetContent side="right" className="w-full gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-2xl data-[side=right]:xl:max-w-3xl">
        <SheetHeader className="gap-1 border-b pr-12 pt-[max(1rem,env(safe-area-inset-top))]">
          <SheetTitle className="truncate">{file.split('/').pop()}</SheetTitle>
          <SheetDescription className="truncate font-mono text-xs" title={file}>{file}</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-auto p-4" data-selectable>
          {diff.isPending ? <p className="flex items-center gap-2 text-muted-foreground"><Spinner />Loading diff…</p>
            : diff.error ? <ErrorAlert error={diff.error} />
            : diff.data.diff ? (
              <pre className="min-w-max rounded-lg bg-surface p-3 text-xs leading-relaxed"><code>
                {diff.data.diff.split('\n').map((line, index) => {
                  const color = line.startsWith('+++ ') || line.startsWith('--- ') ? 'text-muted-foreground'
                    : line.startsWith('+') ? 'text-live' : line.startsWith('-') ? 'text-destructive' : undefined
                  return <span key={index} className={color}>{line}{'\n'}</span>
                })}
              </code></pre>
            ) : <p className="text-muted-foreground">No textual changes to show.</p>}
          {diff.data?.truncated && <p className="mt-2 text-xs text-muted-foreground">The diff was shortened because it’s too large.</p>}
        </div>
      </SheetContent>
    </Sheet>
  )
}
