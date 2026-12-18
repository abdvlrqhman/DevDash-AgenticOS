-- The memory a member's sessions get, on every agent (Agent setup → Memory, Account → Memory): DevDash's own,
-- claude-mem, both, or none, and DevDash memory's options. No row: never chosen, and the member's agent picks the
-- default (both for members who had claude-mem on, DevDash's otherwise). Sent with every session launch.
create table member_memory (
  user_id integer primary key references users(id) on delete cascade,
  mode text not null check (mode in ('devdash', 'claude-mem', 'both', 'off')),
  brief integer not null default 1,
  cards integer not null default 1,
  restore integer not null default 1,
  retention_days integer not null default 180,
  updated_at integer not null default (unixepoch())
);
