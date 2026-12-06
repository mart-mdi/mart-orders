-- Payment QRs: up to two on the form at once, shuffled between orders, and a QR can be removed.
--
-- Many students pay at the same time, and UPI payments fail when too many go to one QR in a short
-- time. So:
--   * Randomise (on by default): every QR that isn't removed is in the pool. Each student sees 2 of
--     them, picked at random for that student; the pick changes after each order they submit, and
--     stays the same while they go to their UPI app and back (it doesn't change on a reload).
--   * Randomise off: the form admin makes up to 2 QRs live by hand; those are shown.
--   * Remove: the QR is never shown again and leaves the admin list. Students who already have it
--     open can still submit for 2 hours, as when a QR is taken down.
--
-- `active` keeps its meaning for submit_order(): "may be paid to now" (with the 2-hour grace after
-- it goes off). It is now derived: randomise on = every QR not removed; off = the ones made live.

alter table public.form_payment_qrs
  add column pinned     boolean not null default false,  -- made live by hand (used when randomise is off)
  add column removed_at timestamptz;
update public.form_payment_qrs set pinned = active;
drop index if exists public.form_qrs_one_active_idx;

-- one row: the form's QR settings
-- (a fixed uuid id, like every other table, so the change log can name the row)
create table public.form_settings (
  id         uuid primary key default '00000000-0000-0000-0000-000000000001'
             check (id = '00000000-0000-0000-0000-000000000001'),
  qr_random  boolean not null default true,
  updated_at timestamptz not null default now()
);
insert into public.form_settings default values;
grant select on public.form_settings to authenticated;
alter table public.form_settings enable row level security;
create policy form_settings_select on public.form_settings for select to authenticated
  using ((select public.is_form_admin()) or (select public.my_role()) is not null);
create trigger form_settings_audit after insert or update or delete on public.form_settings
  for each row execute function public.audit_row();

create or replace function public.form_qr_random()
returns boolean
language sql stable security definer set search_path = ''
as $$
  select coalesce((select s.qr_random from public.form_settings s limit 1), true);
$$;

-- active = what the settings say; only rows that change are written (so activated_at and
-- deactivated_at, set by form_qr_times(), move only when a QR really goes on or off)
create or replace function public.form_qr_sync()
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_random boolean := public.form_qr_random();
begin
  update public.form_payment_qrs q
     set active = (q.removed_at is null and (v_random or q.pinned))
   where q.active is distinct from (q.removed_at is null and (v_random or q.pinned));
end;
$$;

-- a QR added while randomise is on joins the pool straight away; one added while it's off waits to be
-- made live. A row written directly can't go round the rules either.
create or replace function public.form_qr_defaults()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.pinned := coalesce(new.pinned, false) or coalesce(new.active, false);
  end if;
  new.active := new.removed_at is null and (public.form_qr_random() or new.pinned);
  return new;
end;
$$;
-- runs before form_qrs_times (trigger names run in alphabetical order), so the times see the final active
create trigger form_qrs_defaults before insert or update on public.form_payment_qrs
  for each row execute function public.form_qr_defaults();

-- at most 2 made live by hand
create or replace function public.form_qr_pinned_max_two()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if (select count(*) from public.form_payment_qrs where pinned and removed_at is null) > 2 then
    raise exception 'At most 2 QRs can be live at a time. Take one down first.' using errcode = '23514';
  end if;
  return null;
end;
$$;
create trigger form_qrs_pinned_max_two after insert or update on public.form_payment_qrs
  for each statement execute function public.form_qr_pinned_max_two();

-- ---------------------------------------------------------------------------
-- form admin actions

create or replace function public.form_admin_set_qr_random(p_on boolean)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if not public.is_form_admin() then
    raise exception 'Only form admins can do this' using errcode = '42501';
  end if;
  update public.form_settings set qr_random = coalesce(p_on, true), updated_at = now();
  perform public.form_qr_sync();
end;
$$;

-- make a QR live or take it down by hand (counts when randomise is off)
create or replace function public.form_admin_set_qr_live(p_qr_id uuid, p_live boolean)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if not public.is_form_admin() then
    raise exception 'Only form admins can do this' using errcode = '42501';
  end if;
  update public.form_payment_qrs set pinned = coalesce(p_live, false) where id = p_qr_id and removed_at is null;
  if not found then raise exception 'Unknown QR'; end if;
end;
$$;

create or replace function public.form_admin_remove_qr(p_qr_id uuid)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if not public.is_form_admin() then
    raise exception 'Only form admins can do this' using errcode = '42501';
  end if;
  update public.form_payment_qrs set removed_at = now(), pinned = false where id = p_qr_id and removed_at is null;
  if not found then raise exception 'Unknown QR'; end if;
end;
$$;

-- the old one-live-QR action (kept for a form that hasn't been updated yet): this QR is the only one
-- made live by hand; null takes them all down
create or replace function public.form_admin_set_active_qr(p_qr_id uuid)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if not public.is_form_admin() then
    raise exception 'Only form admins can do this' using errcode = '42501';
  end if;
  update public.form_payment_qrs set pinned = false where pinned and id is distinct from p_qr_id;
  if p_qr_id is not null then
    update public.form_payment_qrs set pinned = true where id = p_qr_id and removed_at is null;
    if not found then raise exception 'Unknown QR'; end if;
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- the QRs one student sees: randomise on = 2 of the pool, picked for this student and the number of
-- orders they have sent (a new pair after each order, the same pair on a reload); off = the live ones
create or replace function public.form_qrs_for_me()
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_n   integer;
begin
  select count(*) into v_n from public.form_orders o where o.user_id = v_uid;
  if public.form_qr_random() then
    return coalesce((
      select jsonb_agg(x.j order by x.k)
        from (select jsonb_build_object('id', q.id, 'payee_name', q.payee_name, 'upi_id', q.upi_id,
                                        'image_path', q.image_path) j,
                     md5(q.id::text || ':' || coalesce(v_uid::text, '') || ':' || v_n) k
                from public.form_payment_qrs q
               where q.active and q.removed_at is null
               order by k
               limit 2) x), '[]'::jsonb);
  end if;
  return coalesce((
    select jsonb_agg(x.j order by x.t)
      from (select jsonb_build_object('id', q.id, 'payee_name', q.payee_name, 'upi_id', q.upi_id,
                                      'image_path', q.image_path) j, q.activated_at t
              from public.form_payment_qrs q
             where q.active and q.removed_at is null
             order by q.activated_at
             limit 2) x), '[]'::jsonb);
end;
$$;

-- get_order_form(): as before, plus `qrs` (up to 2). `qr` stays (the first of them) for an older form.
create or replace function public.get_order_form()
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_email text := public.student_email();
  v_round public.form_rounds;
  v_team_only_hidden boolean := false;
  v_qrs jsonb;
begin
  if v_email is null then
    raise exception 'Sign in with your @mdi.ac.in Google account' using errcode = '42501';
  end if;

  select r.* into v_round
    from public.form_rounds r join public.campaigns c on c.id = r.campaign_id
   where r.is_open and not c.locked;
  -- a MART-team-only round is invisible to everyone who is not an active MART member
  if v_round.team_only and public.my_role() is null then
    v_round := null;
    v_team_only_hidden := true;
  end if;
  v_qrs := public.form_qrs_for_me();

  -- prefill: the student's last details
  return jsonb_build_object(
    'round', case when v_round.campaign_id is null then null else (
      select jsonb_build_object(
        'campaign_id', c.id, 'title', coalesce(v_round.title, c.name), 'intro', v_round.intro,
        'item_cap', v_round.item_cap, 'student_batches', v_round.student_batches,
        'courses', v_round.courses, 'sections', v_round.sections,
        'print_batches', v_round.print_batches, 'name_max', v_round.name_max,
        'team_only', v_round.team_only)
        from public.campaigns c where c.id = v_round.campaign_id) end,
    'products', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', p.id, 'name', p.name, 'colour', p.colour, 'price_inr', p.price_inr,
               'sizes', p.sizes, 'description', fp.description, 'photo_paths', fp.photo_paths,
               'allow_custom_size', fp.allow_custom_size)
             order by p.sort_order, p.name)
        from public.products p join public.form_products fp on fp.product_id = p.id
       where p.campaign_id = v_round.campaign_id and fp.shown), '[]'::jsonb),
    'qrs', v_qrs,
    'qr', v_qrs -> 0,
    'me', (select jsonb_build_object('name', b.name, 'phone', b.phone, 'roll_no', b.roll_no,
                                     'batch', b.batch, 'course', b.course, 'section', b.section)
             from public.buyers b
            where b.user_id = auth.uid() or (b.user_id is null and lower(b.email) = v_email)
            order by (b.user_id = auth.uid()) desc nulls last, b.updated_at desc
            limit 1),
    'email', v_email,
    'team_only_round_open', v_team_only_hidden,
    'is_form_admin', public.is_form_admin()
  );
end;
$$;

-- form_admin_state(): as before, plus the randomise setting; removed QRs left out
create or replace function public.form_admin_state()
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not public.is_form_admin() then
    raise exception 'Only form admins can do this' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'rounds', coalesce((
      select jsonb_agg(jsonb_build_object(
               'campaign_id', c.id, 'name', c.name, 'form', to_jsonb(r),
               'orders', (select count(*) from public.form_orders fo where fo.campaign_id = c.id),
               'products', coalesce((
                 select jsonb_agg(jsonb_build_object(
                          'id', p.id, 'name', p.name, 'colour', p.colour, 'price_inr', p.price_inr,
                          'sizes', p.sizes, 'sort_order', p.sort_order,
                          'ordered', (select count(*) from public.order_items i where i.product_id = p.id),
                          'form', to_jsonb(fp)) order by p.sort_order, p.name)
                   from public.products p left join public.form_products fp on fp.product_id = p.id
                  where p.campaign_id = c.id), '[]'::jsonb))
             order by c.created_at desc)
        from public.campaigns c left join public.form_rounds r on r.campaign_id = c.id
       where not c.locked), '[]'::jsonb),
    'qrs', coalesce((select jsonb_agg(to_jsonb(q) order by q.created_at desc)
                       from public.form_payment_qrs q where q.removed_at is null), '[]'::jsonb),
    'qr_random', public.form_qr_random()
  );
end;
$$;

-- with randomise on (the default), every QR that isn't removed is live now
select public.form_qr_sync();

-- ---------------------------------------------------------------------------
-- who may call what
revoke all on function public.form_qr_random(), public.form_qr_sync(), public.form_qr_defaults(),
  public.form_qr_pinned_max_two(), public.form_qrs_for_me(),
  public.form_admin_set_qr_random(boolean), public.form_admin_set_qr_live(uuid, boolean),
  public.form_admin_remove_qr(uuid), public.form_admin_set_active_qr(uuid),
  public.get_order_form(), public.form_admin_state()
  from public, anon;
revoke all on function public.form_qr_sync(), public.form_qr_defaults(), public.form_qr_pinned_max_two(),
  public.form_qrs_for_me() from authenticated;
grant execute on function public.form_qr_random(),
  public.form_admin_set_qr_random(boolean), public.form_admin_set_qr_live(uuid, boolean),
  public.form_admin_remove_qr(uuid), public.form_admin_set_active_qr(uuid),
  public.get_order_form(), public.form_admin_state()
  to authenticated;
