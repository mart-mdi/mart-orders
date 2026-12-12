-- Supabase refuses UPDATE without WHERE from API calls (safeupdate), so the one-row round table
-- is updated "where one". Same functions as 20261213120000_qr_rotation.sql otherwise.

create or replace function public.form_qr_rotate()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_live  public.form_payment_qrs;
  v_next  uuid;
  v_round integer;
  v_used  integer;
begin
  perform pg_advisory_xact_lock(hashtext('form_qr_rotate'));
  select q.* into v_live from public.form_payment_qrs q where q.active;
  if v_live.id is null or v_live.rotation_pos is null or new.qr_id is distinct from v_live.id then
    return null;
  end if;
  select r.round into v_round from public.form_qr_rotation r;
  select count(*) into v_used from public.form_orders o
   where o.qr_id = v_live.id and o.created_at >= v_live.activated_at;
  if v_used < public.form_qr_cap(v_round) then
    return null;
  end if;
  select q.id into v_next from public.form_payment_qrs q
   where q.rotation_pos > v_live.rotation_pos order by q.rotation_pos limit 1;
  if v_next is null then   -- past the last one: next round, from the first
    update public.form_qr_rotation set round = round + 1 where one;
    select q.id into v_next from public.form_payment_qrs q
     where q.rotation_pos is not null order by q.rotation_pos limit 1;
  end if;
  update public.form_payment_qrs set active = false where active and id <> v_next;
  update public.form_payment_qrs set active = true, activated_at = now() where id = v_next;   -- now: its count starts here
  return null;
end;
$$;

create or replace function public.form_admin_set_qr_rotation(p_ids uuid[])
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_n integer := coalesce(cardinality(p_ids), 0);
begin
  if not public.is_form_admin() then
    raise exception 'Only form admins can do this' using errcode = '42501';
  end if;
  if v_n <> (select count(distinct x) from unnest(coalesce(p_ids, '{}')) x)
     or v_n <> (select count(*) from public.form_payment_qrs q where q.id = any (p_ids)) then
    raise exception 'Unknown or repeated QR';
  end if;
  update public.form_payment_qrs set rotation_pos = null where rotation_pos is not null;
  update public.form_payment_qrs q set rotation_pos = x.ord
    from unnest(p_ids) with ordinality as x(id, ord) where q.id = x.id;
  if v_n > 0 and not exists (select 1 from public.form_payment_qrs q where q.active and q.id = any (p_ids)) then
    update public.form_qr_rotation set round = 1 where one;
    update public.form_payment_qrs set active = false where active and id <> p_ids[1];
    update public.form_payment_qrs set active = true, activated_at = now() where id = p_ids[1];
  end if;
end;
$$;

