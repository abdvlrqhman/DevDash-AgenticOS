import { inShell } from './shell'

/**
 * Copies with the browser's copy command, handing it the text in its copy event (so it doesn't depend on selecting a
 * hidden box, which some web views refuse). It must run inside the tap or click itself.
 */
function legacyCopy(text: string): boolean {
  let wrote = false
  const onCopy = (e: ClipboardEvent) => {
    if (!e.clipboardData) return
    e.clipboardData.setData('text/plain', text)
    e.preventDefault()
    e.stopImmediatePropagation()
    wrote = true
  }
  const box = document.createElement('textarea')
  box.value = text
  box.setAttribute('readonly', '') // no keyboard popping up on phones
  box.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none'
  const focused = document.activeElement as HTMLElement | null
  const sel = document.getSelection()
  const ranges = sel ? Array.from({ length: sel.rangeCount }, (_, i) => sel.getRangeAt(i)) : []
  document.addEventListener('copy', onCopy, true)
  document.body.appendChild(box)
  box.focus({ preventScroll: true })
  box.select()
  box.setSelectionRange(0, text.length) // iOS ignores select() alone
  let ok = false
  try { ok = document.execCommand('copy') } catch { ok = false }
  document.removeEventListener('copy', onCopy, true)
  box.remove()
  focused?.focus?.({ preventScroll: true })
  if (sel) { sel.removeAllRanges(); for (const r of ranges) sel.addRange(r) }
  return ok || wrote
}

/**
 * The apps' WebKit views (macOS, iOS, Linux) refuse `navigator.clipboard.writeText`, and once the refusal comes back the
 * tap no longer counts: there the copy command goes first. Chromium-based ones (Windows' WebView2, Android) and browsers
 * take the clipboard API, with the copy command as the fallback.
 */
const webkitShell = () => inShell() && /AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium|Edg\//.test(navigator.userAgent)

/**
 * `navigator.clipboard.writeText` that also works in the apps: rejects when the text didn't get there. Call it straight
 * from the click or tap handler.
 */
export async function writeClipboard(text: string): Promise<void> {
  if ((webkitShell() || !navigator.clipboard?.writeText) && legacyCopy(text)) return
  try {
    await navigator.clipboard.writeText(text)
  } catch (err) {
    if (!legacyCopy(text)) throw err
  }
}
