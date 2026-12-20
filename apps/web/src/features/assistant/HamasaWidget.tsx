import { lazy, Suspense, useEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useBlocker } from '@tanstack/react-router'
import { ConfirmHost } from '@/components/app/confirm'
import { Skeleton } from '@/components/ui/skeleton'
import { Toaster } from '@/components/ui/toaster'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useTopic } from '@/lib/live'
import { AGENT_NAME, WIDGET_PATH } from './store'

const AssistantPanel = lazy(() => import('./AssistantPanel').then((m) => ({ default: m.AssistantPanel })))

const openApp = (path?: string) => window.devdashShell?.openApp?.(path)

/**
 * The desktop app's Hamasa widget: the chat alone, filling a small window of its own in the screen's corner (a
 * shortcut or the tray icon opens it; apps/shell/src-tauri/src/widget.rs). Every other page opens in the app's main
 * window instead (a link in the chat, "Open as a full page", a page Hamasa shows), and Esc hides it.
 */
export function HamasaWidget() {
  const qc = useQueryClient()
  useBlocker({
    shouldBlockFn: ({ next }) => {
      if (next.pathname === WIDGET_PATH) return false
      const search = new URLSearchParams(next.search as Record<string, string>).toString()
      openApp(next.pathname + (search ? `?${search}` : ''))
      return true
    },
    enableBeforeUnload: false,
  })
  useTopic('assistant', (e) => {
    if (e.type === 'changed') void qc.invalidateQueries({ queryKey: ['assistant'] })
    // Hamasa showing a page while they talk to it here: in the app, the way the panel does it there.
    else if (e.type === 'open' && document.hasFocus() && typeof e.path === 'string' && /^\/(?!\/)/.test(e.path)) openApp(e.path)
  })
  useEffect(() => {
    document.title = AGENT_NAME
    // Opened again: straight back to typing, unless they were in something else (a menu, settings).
    const onFocus = () => {
      if (document.activeElement === document.body) document.querySelector<HTMLTextAreaElement>('[data-assistant] textarea')?.focus()
    }
    // Esc hides it, unless something inside used it first (a menu, a dialog, the composer's suggestions).
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (e.target instanceof Element && e.target.closest('[role=menu],[role=dialog],[role=alertdialog],[role=listbox]')) return
      window.devdashShell?.hideWidget?.()
    }
    window.addEventListener('focus', onFocus)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('keydown', onKey)
    }
  }, [])
  return (
    <TooltipProvider>
      <main data-assistant aria-label={AGENT_NAME} className="fixed inset-0 flex flex-col overflow-hidden bg-background">
        <Suspense fallback={<div className="flex flex-col gap-3 p-3">{[0, 1].map((i) => <Skeleton key={i} className="h-14" />)}</div>}>
          <AssistantPanel />
        </Suspense>
      </main>
      <Toaster />
      <ConfirmHost />
    </TooltipProvider>
  )
}
