create table if not exists public.cstudio_compile_rate_limits (
  identifier_hash text primary key check (identifier_hash ~ '^[0-9a-f]{64}$'),
  window_started_at timestamptz not null,
  request_count integer not null check (request_count > 0)
);

create index if not exists cstudio_compile_rate_limits_window_idx
  on public.cstudio_compile_rate_limits (window_started_at);

alter table public.cstudio_compile_rate_limits enable row level security;
revoke all on table public.cstudio_compile_rate_limits from anon, authenticated;

create or replace function public.consume_cstudio_compile_rate_limit(
  p_identifier_hash text,
  p_limit integer,
  p_window_seconds integer
)
returns table (allowed boolean, retry_after_seconds integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_window_started_at timestamptz;
  v_request_count integer;
begin
  if p_identifier_hash !~ '^[0-9a-f]{64}$'
     or p_limit < 1 or p_limit > 100
     or p_window_seconds < 1 or p_window_seconds > 86400 then
    raise exception 'Invalid rate-limit arguments';
  end if;

  with stale as (
    select identifier_hash
    from public.cstudio_compile_rate_limits
    where window_started_at < v_now - interval '1 day'
    order by window_started_at
    limit 100
  )
  delete from public.cstudio_compile_rate_limits as expired
  using stale
  where expired.identifier_hash = stale.identifier_hash;

  insert into public.cstudio_compile_rate_limits as rate_limit (
    identifier_hash,
    window_started_at,
    request_count
  )
  values (p_identifier_hash, v_now, 1)
  on conflict (identifier_hash) do update
  set
    window_started_at = case
      when rate_limit.window_started_at <= v_now - make_interval(secs => p_window_seconds) then v_now
      else rate_limit.window_started_at
    end,
    request_count = case
      when rate_limit.window_started_at <= v_now - make_interval(secs => p_window_seconds) then 1
      else rate_limit.request_count + 1
    end
  returning window_started_at, request_count
  into v_window_started_at, v_request_count;

  return query
  select
    v_request_count <= p_limit,
    case
      when v_request_count <= p_limit then 0
      else greatest(
        1,
        ceil(extract(epoch from (
          v_window_started_at + make_interval(secs => p_window_seconds) - v_now
        )))::integer
      )
    end;
end;
$$;

revoke all on function public.consume_cstudio_compile_rate_limit(text, integer, integer)
  from public, anon, authenticated;
grant execute on function public.consume_cstudio_compile_rate_limit(text, integer, integer)
  to service_role;
