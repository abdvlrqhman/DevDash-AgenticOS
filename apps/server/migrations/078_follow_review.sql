-- A message a person typed in the session's message box (the owner or a teammate), as opposed to one DevDash, a job,
-- another session, autopilot or Hamasa sent: Hamasa's follow-ups stop only for a person taking over.
alter table claude_message_senders add column typed integer not null default 0;
-- Following, what the member sees and Hamasa decides: the last time a session woke Hamasa and why, and until when
-- Hamasa asked to hear about it only if it asks, fails or stops (follow_keep with minutes).
alter table assistant_follows add column woke_kind text;
alter table assistant_follows add column woke_at integer;
alter table assistant_follows add column quiet_until integer;
