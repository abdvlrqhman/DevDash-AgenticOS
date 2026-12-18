import { test } from 'node:test'
import assert from 'node:assert/strict'
import { redact } from './redact.ts'

test('redact: known key shapes, JWTs, private keys, URL passwords and secret assignments go', () => {
  const cases: [string, string][] = [
    ['key sk-ant-api03-AbCdEf0123456789xyz here', 'key [redacted] here'],
    ['OPENAI=sk-proj-abcdefghijklmnopqrstuvwxyz012345', 'OPENAI=[redacted]'],
    ['gh: ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'gh: [redacted]'],
    ['github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz', '[redacted]'],
    ['AKIAIOSFODNN7EXAMPLE is the id', '[redacted] is the id'],
    ['postgres://app:hunter2@db:5432/x', 'postgres://app:[redacted]@db:5432/x'],
    ['DB_PASSWORD=hunter2', 'DB_PASSWORD=[redacted]'],
    [`"api_key": "${'a1b2c3d4'}${'e5f6g7h8'}"`, '"api_key": "[redacted]"'],
    ['AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'AWS_SECRET_ACCESS_KEY=[redacted]'],
    ['Authorization: Bearer abcdefghijklmnop0123', 'Authorization: Bearer [redacted]'],
    [`t ${['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'].join('.')}`, 't [redacted]'],
  ]
  for (const [input, want] of cases) assert.equal(redact(input), want, input)
  const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----'
  assert.equal(redact(`a ${pem} b`), 'a [redacted private key] b')
})

test('redact: ordinary engineering text stays', () => {
  for (const t of ['max_tokens=200000', 'tokenizer: porter', 'token budget is 300 tokens', 'author: Omar', 'https://github.com/a/b/pull/12',
    'the password reset flow (074_password_resets.sql)', 'git commit -m "Fix session token refresh"']) assert.equal(redact(t), t, t)
})
