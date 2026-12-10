alter table autopilot add column sv_shared_model_id text references shared_models(id) on delete set null;

create table hamasa_shared_chats (
  share_id text primary key references shared_models(id) on delete cascade,
  chat_id text not null unique references shared_model_chats(id) on delete cascade,
  selected integer not null check (selected in (0, 1))
);
