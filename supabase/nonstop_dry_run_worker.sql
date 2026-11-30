-- Apply to the isolated Supabase branch only, after sealing the manifest.
-- The runner never writes to properties or rental_properties.
create table if not exists nonstop_recovery.worker_lease (
  slot boolean primary key default true check (slot),
  owner uuid not null,
  expires_at timestamptz not null,
  paused_until timestamptz not null default '-infinity'
);

create or replace function public.nonstop_recovery_claim(p_owner uuid)
returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
declare
  acquired boolean;
  rows jsonb;
begin
  if not exists (select 1 from nonstop_recovery.manifest_versions where version=1 and total=3082) then
    raise exception 'manifest_not_sealed';
  end if;
  insert into nonstop_recovery.worker_lease (slot,owner,expires_at)
  values (true,p_owner,clock_timestamp()+interval '120 seconds')
  on conflict (slot) do update set owner=excluded.owner, expires_at=excluded.expires_at
    where nonstop_recovery.worker_lease.expires_at <= clock_timestamp()
      and nonstop_recovery.worker_lease.paused_until <= clock_timestamp()
  returning true into acquired;
  if acquired is distinct from true then
    return jsonb_build_object('state','waiting');
  end if;
  select jsonb_agg(to_jsonb(pending) order by pending.uuid) into rows from (
    select m.uuid,m.external_id,m.code,m.expected_revision
    from nonstop_recovery.manifest_v1 m
    where not exists(select 1 from nonstop_recovery.checkpoints_v1 c where c.uuid=m.uuid)
    order by m.uuid limit 2
  ) pending;
  return jsonb_build_object('state',case when rows is null then 'complete' else 'work' end,'rows',rows);
end $$;

create or replace function public.nonstop_recovery_checkpoint(p_owner uuid,p_uuid uuid,p_result jsonb)
returns boolean language plpgsql security definer set search_path = pg_catalog as $$
begin
  perform 1 from nonstop_recovery.worker_lease
    where slot and owner=p_owner and expires_at>clock_timestamp() for update;
  if not found then return false; end if;
  insert into nonstop_recovery.checkpoints_v1(uuid,result) values(p_uuid,p_result)
    on conflict(uuid) do nothing;
  return true;
end $$;

create or replace function public.nonstop_recovery_release(p_owner uuid,p_pause_seconds integer)
returns boolean language plpgsql security definer set search_path = pg_catalog as $$
begin
  update nonstop_recovery.worker_lease set expires_at=clock_timestamp(),
    paused_until=clock_timestamp()+make_interval(secs=>greatest(p_pause_seconds,0))
  where slot and owner=p_owner and expires_at>clock_timestamp();
  return found;
end $$;

revoke execute on function public.nonstop_recovery_claim(uuid), public.nonstop_recovery_checkpoint(uuid,uuid,jsonb),
  public.nonstop_recovery_release(uuid,integer) from public, anon, authenticated;
grant execute on function public.nonstop_recovery_claim(uuid), public.nonstop_recovery_checkpoint(uuid,uuid,jsonb),
  public.nonstop_recovery_release(uuid,integer) to service_role;
