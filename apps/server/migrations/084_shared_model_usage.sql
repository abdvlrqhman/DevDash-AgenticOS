alter table shared_model_turns
  add column total_tokens integer check (total_tokens >= 0);

alter table shared_model_turns
  add column estimated_cost_usd real check (estimated_cost_usd >= 0);
