import { test } from 'node:test'
import assert from 'node:assert/strict'
import { updateNotice } from './agent-update.ts'

test('the "waiting to update" notice says what the agent waits for, in plain words', () => {
  const none = { answering: 0, waiting: 0, background: 0, uploads: 0 }
  assert.equal(updateNotice({ ...none, answering: 2 }),
    'Your DevDash agent is waiting to update: 2 sessions are answering. It updates by itself when they finish.')
  assert.equal(updateNotice({ ...none, background: 1 }),
    'Your DevDash agent is waiting to update: a session is running background commands. It updates by itself when that finishes.')
  assert.equal(updateNotice({ answering: 1, waiting: 2, background: 0, uploads: 1 }),
    'Your DevDash agent is waiting to update: a session is answering, 2 sessions are waiting for an answer and an upload is in progress. It updates by itself when they finish.')
  assert.equal(updateNotice(none), 'Your DevDash agent is updating now.')
  assert.match(updateNotice(null), /waiting to update\. It updates by itself once your sessions finish/)
})
