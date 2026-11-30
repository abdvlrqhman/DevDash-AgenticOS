#!/usr/bin/node
// T3 launches this as its OpenCode binary. execve preserves stdio and T3's process lifecycle.
import { join } from 'node:path'
import { homedir } from 'node:os'
import { poolProvider } from '../apps/agent/src/account-pool.ts'

try {
  const profile = process.env.DEVDASH_T3_POOL_PROFILE
  if (!profile) throw new Error('Missing account pool profile.')
  const bin = '/opt/devdash/opencode/current/bin/opencode'
  const argv = [bin, ...process.argv.slice(2)]
  if (argv.includes('--version')) process.execve(bin, argv, process.env)
  const pool = await poolProvider(profile, process.env.DEVDASH_POOL_OTHER_ONLY === '1' ? 'other' : undefined)
  if (!pool.ids.length) throw new Error('No accounts offer models yet.')
  const inherited = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}')
  const config = { ...inherited, ...pool.config, model: `devdash-pool/${pool.ids[0]}` }
  process.execve(bin, argv, { ...process.env, ...pool.env,
    OPENCODE_DB: join(homedir(), '.opencode-profiles', profile, 'opencode.db'),
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
  })
} catch {
  process.stderr.write('Could not start the DevDash account pool. Check its connection in Agent setup.\n')
  process.exitCode = 1
}
