-- Agent-to-agent delegation: a session hands a task to another coding agent, which
-- runs as a child session of the same member. One row per delegation, from the approval card (no child yet) on.
-- state: asking (waits for the member's Allow), starting, started, denied, stopped (by its parent: no more reports),
-- failed (the child couldn't start). depth: 1 for a top-level session's child, 2 for its grandchild.
create table claude_delegations (
  id integer primary key,
  parent_id text not null references claude_sessions(id) on delete cascade,
  child_id text references claude_sessions(id) on delete set null,
  owner_id integer not null references users(id) on delete cascade,
  harness text not null,
  model text,
  title text not null,
  task text not null,
  worktree text not null default 'same',
  depth integer not null,
  by_hand integer not null default 0,
  state text not null default 'asking',
  -- Follow-up messages the parent's agent sent it (capped, so two agents can't talk forever on the member's account).
  messages integer not null default 0,
  reply text,
  -- Messages DevDash sent it (the task, follow-ups, its own delegations' reports) that no turn end has answered yet: a
  -- turn ending with none was one the member typed in the child themselves, which doesn't start the parent (its reply
  -- waits in `aside` for the parent's agent). `held`: a report it owes while it waits on its own delegations.
  owes integer not null default 0,
  held integer not null default 0,
  aside text,
  reported_at integer,
  sent_at integer,
  created_at integer not null default (unixepoch())
);
create unique index claude_delegations_child on claude_delegations(child_id);
create index claude_delegations_parent on claude_delegations(parent_id);
create index claude_delegations_owner on claude_delegations(owner_id, state);

-- Each member's delegation settings; no row: the defaults (off; once on, ask first, and every agent takes tasks).
create table delegation_settings (
  user_id integer primary key references users(id) on delete cascade,
  enabled integer not null default 0,
  targets text not null default 'claude,opencode,codex,antigravity',
  hints text not null default '',
  ask integer not null default 1,
  max_depth integer not null default 2,
  max_running integer not null default 3,
  max_children integer not null default 5,
  updated_at integer not null default (unixepoch())
);
