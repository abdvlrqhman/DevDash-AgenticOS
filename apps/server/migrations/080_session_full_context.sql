-- Claude Code compacts at the full 1M context (its own default is about 400k since 2.1.334); 0: the person's own Claude Code setting.
alter table claude_sessions add column full_context integer not null default 1;
