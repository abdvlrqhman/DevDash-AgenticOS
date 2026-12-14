-- A delegated task's session is a sub-session of the one that handed it out: reached from its parent, not listed among
-- the member's own sessions.
update claude_sessions set listed = 0 where id in (select child_id from claude_delegations where child_id is not null);
