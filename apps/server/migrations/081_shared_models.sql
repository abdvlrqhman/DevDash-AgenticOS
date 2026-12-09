create table shared_models (
  id text primary key,
  admin_id integer not null references users(id),
  recipient_id integer not null references users(id),
  model text not null,
  name text not null,
  provider text not null,
  effort text,
  created_at integer not null default (unixepoch()),
  revoked_at integer,
  check (admin_id <> recipient_id)
);

create unique index shared_models_active_selection
  on shared_models (admin_id, recipient_id, model, coalesce(effort, '')) where revoked_at is null;
create index shared_models_recipient on shared_models (recipient_id, revoked_at);

create table shared_model_chats (
  id text primary key,
  share_id text not null references shared_models(id),
  title text,
  updated_at integer not null default (unixepoch())
);
create index shared_model_chats_share on shared_model_chats (share_id, updated_at);

create table shared_model_turns (
  id text primary key,
  chat_id text not null references shared_model_chats(id),
  prompt text not null,
  reply text,
  status text not null check (status in ('working', 'completed', 'failed'))
);
create index shared_model_turns_chat on shared_model_turns (chat_id);
