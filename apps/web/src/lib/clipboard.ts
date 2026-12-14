import { inShell } from './shell'

/**
 * Copies by selecting the text and running the browser's copy command. It must run inside the tap or click itself,
 * which is why it goes first in the apps: their web views (WKWebView on macOS and iOS, Android's WebView, WebKitGTK)
 * often refuse `navigator.clipboard.writeText`, and once that refusal comes back the tap no longer counts.
 */
function selectAndCopy(text: string): boolean {
  const box = document.createElement('textarea')
  box.value = text
  box.setAttribute('readonly', '') // no keyboard popping up on phones
  box.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none'
  const focused = document.activeElement as HTMLElement | null
  const sel = document.getSelection()
  const ranges = sel ? Array.from({ length: sel.rangeCount }, (_, i) => sel.getRangeAt(i)) : []
  document.body.appendChild(box)
  box.focus({ preventScroll: true })
  box.select()
  box.setSelectionRange(0, text.length) // iOS ignores select() alone
  let ok = false
  try { ok = document.execCommand('copy') } catch { ok = false }
  box.remove()
  focused?.focus?.({ preventScroll: true })
  if (sel) { sel.removeAllRanges(); for (const r of ranges) sel.addRange(r) }
  return ok
}

/**
 * `navigator.clipboard.writeText` that also works in the apps: rejects when the text didn't get there. Call it straight
 * from the click or tap handler.
 */
export async function writeClipboard(text: string): Promise<void> {
  if ((inShell() || !navigator.clipboard?.writeText) && selectAndCopy(text)) return
  try {
    await navigator.clipboard.writeText(text)
  } catch (err) {
    if (!selectAndCopy(text)) throw err
  }
}
