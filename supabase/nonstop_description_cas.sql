-- Install in an isolated database first. Invoke as the database operator only.
create schema if not exists nonstop_recovery;
revoke all on schema nonstop_recovery from public, anon, authenticated;

create table if not exists nonstop_recovery.description_journal (
  operation_id uuid primary key,
  property_id uuid not null,
  external_id text not null,
  expected_revision timestamptz not null,
  applied_revision timestamptz not null,
  before_description jsonb,
  after_hash bytea not null,
  rolled_back_at timestamptz
);

create or replace function nonstop_recovery.apply_description(
  p_operation uuid, p_id uuid, p_external_id text, p_revision timestamptz, p_description text
) returns text language plpgsql set search_path = pg_catalog as $$
declare
  row_before public.properties%rowtype;
  previous nonstop_recovery.description_journal%rowtype;
  next_revision timestamptz;
  content_hash bytea;
begin
  if p_operation is null or p_id is null or p_external_id is null
     or p_external_id !~ '^nonstop:[a-f0-9]{24}$' or p_revision is null
     or p_description is null or p_description !~ '[^[:space:]]' then
    return 'invalid_payload';
  end if;
  content_hash := sha256(convert_to(p_description, 'UTF8'));
  select * into row_before from public.properties
  where id = p_id and external_id = p_external_id for update;
  if not found then return 'identity_mismatch'; end if;

  select * into previous from nonstop_recovery.description_journal where operation_id = p_operation;
  if found then
    if (previous.property_id, previous.external_id, previous.expected_revision, previous.after_hash)
       is distinct from (p_id, p_external_id, p_revision, content_hash) then return 'operation_conflict'; end if;
    if previous.rolled_back_at is not null then return 'rolled_back'; end if;
    return 'already_applied';
  end if;

  if row_before.updated_at is distinct from p_revision then return 'revision_conflict'; end if;
  if row_before.active is distinct from true or row_before.source is distinct from 'usados'
     or row_before.raw_data->>'operation' is distinct from 'VENDA'
     or row_before.raw_data->>'transaction_status' is distinct from 'SEM_OBSERVACOES'
     or jsonb_typeof(row_before.raw_data) is distinct from 'object' then return 'not_eligible'; end if;
  if coalesce(row_before.raw_data->>'description','') ~ '[^[:space:]]' then return 'description_preserved'; end if;

  update public.properties
  set raw_data = jsonb_set(raw_data, '{description}', to_jsonb(p_description)),
      updated_at = greatest(clock_timestamp(), p_revision + interval '1 microsecond')
  where id = p_id and updated_at = p_revision
  returning updated_at into next_revision;
  if not found then return 'revision_conflict'; end if;

  insert into nonstop_recovery.description_journal values
  (p_operation, p_id, p_external_id, p_revision, next_revision,
   row_before.raw_data->'description', content_hash, null);
  return 'applied';
end $$;

create or replace function nonstop_recovery.rollback_description(p_operation uuid)
returns text language plpgsql set search_path = pg_catalog as $$
declare
  saved nonstop_recovery.description_journal%rowtype;
begin
  select * into saved from nonstop_recovery.description_journal where operation_id = p_operation;
  if not found then return 'unknown_operation'; end if;
  if saved.rolled_back_at is not null then return 'already_rolled_back'; end if;

  update public.properties
  set raw_data = case when saved.before_description is null then raw_data - 'description'
                      else jsonb_set(raw_data, '{description}', saved.before_description) end,
      updated_at = greatest(clock_timestamp(), saved.applied_revision + interval '1 microsecond')
  where id = saved.property_id and external_id = saved.external_id
    and updated_at = saved.applied_revision
    and sha256(convert_to(raw_data->>'description', 'UTF8')) = saved.after_hash;
  if not found then return 'revision_conflict'; end if;

  update nonstop_recovery.description_journal set rolled_back_at = clock_timestamp()
  where operation_id = p_operation;
  return 'rolled_back';
end $$;

revoke execute on function nonstop_recovery.apply_description(uuid,uuid,text,timestamptz,text) from public, anon, authenticated;
revoke execute on function nonstop_recovery.rollback_description(uuid) from public, anon, authenticated;
