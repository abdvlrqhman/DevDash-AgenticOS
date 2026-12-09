-- Keep the scope after a project is purged so its grants never become account-wide grants.
alter table shared_models add column project_id integer references projects(id) on delete set null;
alter table shared_models add column project_only integer not null default 0
  check (project_only in (0, 1) and (project_only = 1 or project_id is null));

drop index shared_models_active_selection;
create unique index shared_models_active_selection
  on shared_models (admin_id, recipient_id, model, coalesce(effort, '')) where revoked_at is null and project_only = 0;
create unique index shared_models_active_project
  on shared_models (project_id, recipient_id) where revoked_at is null and project_only = 1;
