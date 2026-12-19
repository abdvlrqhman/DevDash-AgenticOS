import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hook, setEmitter } from './claude.ts'

test("CLI hooks: an idle reminder isn't waiting on the person, and a stop says what it left running", () => {
  const events: Record<string, unknown>[] = []
  setEmitter((e) => void events.push(e))
  const id = '0f5e7a3c-1b2d-4e5f-8a9b-0c1d2e3f4a5b'
  hook({ session_id: id, hook_event_name: 'Notification', notification_type: 'idle_prompt' })
  assert.deepEqual(events, [], 'idle for a minute after its answer: still idle')
  hook({ session_id: id, hook_event_name: 'Notification', notification_type: 'permission_prompt' })
  assert.deepEqual(events.pop(), { ev: 'claude.status', id, status: 'waiting' })
  hook({ session_id: id, hook_event_name: 'Stop', out: 2 })
  assert.deepEqual(events.splice(0), [{ ev: 'claude.crons', id, count: 2 }, { ev: 'claude.status', id, status: 'idle' }])
  hook({ session_id: id, hook_event_name: 'SessionEnd' })
  assert.deepEqual(events.splice(0), [{ ev: 'claude.crons', id, count: 0 }, { ev: 'claude.status', id, status: 'stopped' }])
})
