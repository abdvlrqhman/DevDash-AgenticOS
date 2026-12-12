-- 1: only the service's owner can open it, whatever its project's (or session's) sharing; 0 follows that sharing.
-- "Only me" and a public link can't both hold: going private turns the link off (apps/server/src/modules/services/service.ts).
alter table services add column private integer not null default 0 check (private = 0 or public = 0);
