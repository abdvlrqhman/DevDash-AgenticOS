drop index shared_models_active_project;
create unique index shared_models_active_project
  on shared_models (project_id, admin_id, recipient_id, model, coalesce(effort, ''))
  where revoked_at is null and project_only = 1;
