-- A session a person stopped stays stopped: nothing automated (a job, another session, Hamasa, autopilot, delegation,
-- restart recovery) wakes it until its owner, or whoever stopped it, writes in it again or presses Resume.
alter table claude_sessions add column stopped_by integer references users(id) on delete set null;
