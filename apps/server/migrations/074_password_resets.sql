-- One-time sign-in reset links an admin makes for a member who is locked out (no email: the admin sends it privately).
-- One row per member: a new link replaces the earlier one.
create table password_resets (
  id integer primary key,
  token_hash text not null unique,
  user_id integer not null unique references users(id) on delete cascade,
  totp_secret text,                       -- set when two-step sign-in is reset too: the new secret, sealed, aad "totp:reset:<token_hash>"
  expires_at integer not null,
  created_by integer references users(id),
  used_at integer,
  failures integer not null default 0,    -- wrong codes for the member's current authenticator; the link stops working after 5
  created_at integer not null default (unixepoch())
);
