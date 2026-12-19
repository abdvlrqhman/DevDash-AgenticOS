// Forwards a Claude Code hook event to this member's DevDash agent, which turns it into session status.
// Never blocks or fails Claude: no agent, no problem; always exits 0 with no output.
import { connect } from 'node:net'

const path = process.env.DEVDASH_AGENT_SOCKET
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => (input += d))
process.stdin.on('end', () => {
  if (!path) return
  let p
  try {
    const all = JSON.parse(input)
    p = { session_id: all.session_id, hook_event_name: all.hook_event_name }
    // Which notification (a permission prompt asks; an idle reminder doesn't), and what a stop leaves running.
    if (typeof all.notification_type === 'string') p.notification_type = all.notification_type
    if (Array.isArray(all.background_tasks) || Array.isArray(all.session_crons)) p.out = (all.background_tasks?.length ?? 0) + (all.session_crons?.length ?? 0)
  } catch {
    return
  }
  const sock = connect(path)
  sock.on('connect', () => sock.end(JSON.stringify({ op: 'hook', payload: p }) + '\n'))
  sock.on('error', () => {})
  setTimeout(() => process.exit(0), 1500).unref()
})
