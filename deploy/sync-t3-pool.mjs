// The same member-agent operation as Agent setup's Sync button. No credential travels in this message.
import { connect } from 'node:net'
import { userInfo } from 'node:os'
import { createInterface } from 'node:readline/promises'

const socket = connect(process.env.DEVDASH_AGENT_SOCKET || `/run/devdash/agent-${userInfo().username}.sock`)
socket.setTimeout(100_000, () => socket.destroy(new Error('Timed out waiting for T3.')))
try {
  const lines = createInterface({ input: socket })
  socket.write(JSON.stringify({ op: 't3.pool.sync' }) + '\n')
  const { value } = await lines[Symbol.asyncIterator]().next()
  const response = JSON.parse(value)
  if (!response.ok || typeof response.message !== 'string') throw new Error('Sync failed.')
  console.log(response.message)
} catch {
  process.exitCode = 1
} finally {
  socket.destroy()
}
