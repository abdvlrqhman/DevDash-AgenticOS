import { test } from 'node:test'
import assert from 'node:assert/strict'
import { followLabel, followLight, followNeedsYou, wokeLabel } from './follow-label.ts'

test('a followed session reads as its replies, as Hamasa having told them, or as needing them itself', () => {
  const on = { state: 'on', replies: 2, maxReplies: 5 }
  assert.equal(followLabel(on, 'working'), '2/5 replies')
  assert.equal(followLabel(on, 'idle'), '2/5 replies', 'idle with nothing reported is not "waits for you"')
  assert.equal(followLabel({ ...on, state: 'waiting_you' }, 'idle'), 'Hamasa told you')
  assert.equal(followLabel(on, 'waiting'), 'needs you', 'a question or permission in the session itself')
  assert.equal(followLabel({ ...on, state: 'waiting_you' }, 'error'), 'needs you')
  assert.deepEqual(['waiting', 'error', 'idle', 'working'].map(followNeedsYou), [true, true, false, false])
  assert.deepEqual(['working', 'waiting', 'error', 'idle', 'stopped'].map(followLight), ['live', 'waiting', 'error', 'idle', 'idle'])
})

test('why Hamasa last woke about a session, and when it keeps quiet about it', () => {
  const clock = (s: number) => `t${s}`
  assert.equal(wokeLabel({ woke: null, quietUntil: null }, 1000, clock), "Hasn't woken Hamasa yet.")
  assert.equal(wokeLabel({ woke: { kind: 'finished', at: 1000 - 600 }, quietUntil: null }, 1000, clock), 'Woke Hamasa 10 min ago: it finished a turn.')
  assert.equal(wokeLabel({ woke: { kind: 'asks', at: 990 }, quietUntil: 2800 }, 1000, clock), 'Woke Hamasa just now: it asked a question. Until t2800, only a question, a failure or a stop wakes it.')
  assert.equal(wokeLabel({ woke: { kind: 'failed', at: 1000 - 7200 }, quietUntil: 900 }, 1000, clock), 'Woke Hamasa 2 h ago: it failed.', 'quiet time over')
})
