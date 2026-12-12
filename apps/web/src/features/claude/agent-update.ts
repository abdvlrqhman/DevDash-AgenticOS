/** What a member's agent waits for before it restarts onto a deploy's new code (server status/service.ts agentUpdate). */
export type Holds = { answering: number; waiting: number; background: number; uploads: number }

/** "2 sessions are answering and an upload is in progress". Empty: nothing, it restarts within seconds. Pure, tested. */
export function waitsFor(h: Holds) {
  const n = (k: number, one: string, many: string) => (k === 1 ? one : `${k} ${many}`)
  const parts = [
    h.answering && n(h.answering, 'a session is answering', 'sessions are answering'),
    h.waiting && n(h.waiting, 'a session is waiting for an answer', 'sessions are waiting for an answer'),
    h.background && n(h.background, 'a session is running background commands', 'sessions are running background commands'),
    h.uploads && n(h.uploads, 'an upload is in progress', 'uploads are in progress'),
  ].filter((p): p is string => !!p)
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : (parts[0] ?? '')
}

/** The member's notice. Null holds: an agent from before it could say what it waits for. Pure, tested. */
export function updateNotice(h: Holds | null) {
  if (!h) return 'Your DevDash agent is waiting to update. It updates by itself once your sessions finish.'
  const what = waitsFor(h)
  if (!what) return 'Your DevDash agent is updating now.'
  const one = h.answering + h.waiting + h.background + h.uploads === 1
  return `Your DevDash agent is waiting to update: ${what}. It updates by itself when ${one ? 'that finishes' : 'they finish'}.`
}
