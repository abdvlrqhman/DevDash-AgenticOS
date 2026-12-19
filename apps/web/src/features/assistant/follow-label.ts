/**
 * How a followed session reads in the strip and the chip. "needs you": the session itself asks something, waits for a
 * permission or failed. "Hamasa told you": Hamasa reported it and waits for their word. Otherwise its replies so far.
 * `status`: the session's live status. Pure, tested.
 */
export const followLabel = (f: { state: string; replies: number; maxReplies: number }, status: string) =>
  status === 'waiting' || status === 'error' ? 'needs you' : f.state === 'waiting_you' ? 'Hamasa told you' : `${f.replies}/${f.maxReplies} replies`
/** Whether the label asks for the member's attention (the amber tone). */
export const followNeedsYou = (status: string) => status === 'waiting' || status === 'error'
/** A followed session's status as the status light shows it. */
export const followLight = (status: string) => (status === 'working' ? 'live' : status === 'waiting' ? 'waiting' : status === 'error' ? 'error' : 'idle')

const WOKE: Record<string, string> = {
  finished: 'it finished a turn', failed: 'it failed', asks: 'it asked a question', approval: 'it waited for your approval',
  waits: 'it waited for you', stopped: 'a teammate stopped it',
}
const ago = (s: number) => (s < 90 ? 'just now' : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`)
/**
 * Why Hamasa last looked at a followed session, and whether it's keeping quiet about it for now. Times in unix seconds;
 * `clock`: the hour and minute as the member reads them. Pure, tested.
 */
export function wokeLabel(f: { woke: { kind: string; at: number } | null; quietUntil: number | null }, nowS: number, clock: (s: number) => string) {
  return [
    f.woke ? `Woke Hamasa ${ago(Math.max(0, nowS - f.woke.at))}: ${WOKE[f.woke.kind] ?? f.woke.kind}.` : 'Hasn\'t woken Hamasa yet.',
    f.quietUntil && f.quietUntil > nowS ? `Until ${clock(f.quietUntil)}, only a question, a failure or a stop wakes it.` : '',
  ].filter(Boolean).join(' ')
}
