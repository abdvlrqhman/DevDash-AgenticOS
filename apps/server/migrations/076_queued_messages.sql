-- A message waiting in a session's queue (sent while it was busy, not taken in yet), as it went to the member's agent:
-- kept until the agent says it took it, so a restart of the agent can't lose it (the server sends it again, once).
alter table claude_message_senders add column queued text;      -- the message's content (JSON), while it waits
alter table claude_message_senders add column queued_at integer;
-- Session lists count what waits in each.
create index claude_message_senders_queued on claude_message_senders(session_id) where queued is not null;
