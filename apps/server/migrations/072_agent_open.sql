-- Agents a member let teammates and automations use (Agent setup, under Codex and Antigravity). A row: on, and that
-- member's sessions on it are no longer driven only by their own hand (claude/service.ts ownerOnly). None: off, the default.
create table agent_open (
  user_id integer not null references users(id) on delete cascade,
  harness text not null,
  primary key (user_id, harness)
);
