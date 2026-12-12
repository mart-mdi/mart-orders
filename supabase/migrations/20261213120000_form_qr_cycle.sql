-- Payment QRs: every QR can be live at once, and the form shows ONE at a time, in turn.
--
-- Many students pay at the same time, and UPI payments fail when too many go to one person's QR in a
-- short time. So the live QRs take turns, in their set order (sort_order):
--   * first round: each QR is shown for 10 submitted orders, then the next one takes over;
--   * after every QR has had its turn, the cycle starts again with 5 orders each, and stays at 5.
-- Counting starts afresh whenever the set of live QRs changes (one added, removed, made live or taken
-- down, or the order changed). The count is every order submitted since then, in any round.
-- A student whose payment keeps failing can ask for another QR: the form gets every live QR in order
-- and moves on to the next one. submit_order() already accepts any live QR (or one taken down in the
-- last 2 hours), so it doesn't change.
--
-- A QR can now be stored as its UPI link (upi_uri, e.g. upi://pay?pa=...&pn=...) instead of an image:
-- the form draws the QR from it. Existing QRs keep their image.

drop index if exists public.form_qrs_one_active_idx;

alter table public.form_payment_qrs
  add column upi_uri    text check (upi_uri is null or upi_uri ~* '^upi://pay\?'),
  add column sort_order integer not null default 0;
alter table public.form_payment_qrs alter column image_path drop not null;
alter table public.form_payment_qrs
  add constraint form_qrs_image_or_link check (image_path is not null or upi_uri is not null);

-- where the turn-taking started: one row
create table public.form_qr_cycle (
  id         uuid primary key default '00000000-0000-0000-0000-000000000001'
             check (id = '00000000-0000-0000-0000-000000000001'),
  started_at timestamptz not null default now()
);
insert into public.form_qr_cycle default values;
alter table public.form_qr_cycle enable row level security;   -- read only through form_qr_now()

-- the set of live QRs (or their order) changed: start counting again from the first QR
create or replace function public.form_qr_cycle_reset()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  update public.form_qr_cycle set started_at = clock_timestamp();
  return null;
end;
$$;
create trigger form_qrs_cycle_reset
  after insert or delete or update of active, sort_order on public.form_payment_qrs
  for each statement execute function public.form_qr_cycle_reset();

-- which QR's turn it is after p_done orders, with p_n live QRs: 10 orders each the first time round,
-- then 5 each, round and round
create or replace function public.form_qr_slot(p_done integer, p_n integer)
returns integer
language sql immutable set search_path = ''
as $$
  select case
    when coalesce(p_n, 0) <= 0 then null
    when p_done < 10 * p_n then p_done / 10
    else ((p_done - 10 * p_n) / 5) % p_n
  end;
$$;

-- the live QRs in order, whose turn it is, and how far the count has got
create or replace function public.form_qr_now()
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_qrs   jsonb;
  v_n     integer;
  v_done  integer;
  v_index integer;
begin
  select coalesce(jsonb_agg(jsonb_build_object('id', q.id, 'payee_name', q.payee_name, 'upi_id', q.upi_id,
                                               'image_path', q.image_path, 'upi_uri', q.upi_uri)
                            order by q.sort_order, q.created_at, q.id), '[]'::jsonb),
         count(*)::integer
    into v_qrs, v_n
    from public.form_payment_qrs q where q.active;
  select count(*)::integer into v_done
    from public.form_orders o, public.form_qr_cycle c
   where o.submitted_at >= c.started_at;
  v_index := public.form_qr_slot(v_done, v_n);
  return jsonb_build_object(
    'qrs', v_qrs,
    'index', v_index,
    'qr', case when v_index is null then null else v_qrs -> v_index end,
    'orders_since_start', v_done,
    'per_turn', case when v_done < 10 * v_n then 10 else 5 end);
end;
$$;

-- the form's call when a student reaches the payment step (the QR may have moved on since the page loaded)
create or replace function public.get_payment_qrs()
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
begin
  if public.student_email() is null and not public.is_form_admin() then
    raise exception 'Sign in with your @mdi.ac.in Google account' using errcode = '42501';
  end if;
  return public.form_qr_now();
end;
$$;

-- a QR on or off by itself (any number can be live)
create or replace function public.form_admin_set_qr_live(p_qr_id uuid, p_live boolean)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if not public.is_form_admin() then
    raise exception 'Only form admins can do this' using errcode = '42501';
  end if;
  update public.form_payment_qrs set active = coalesce(p_live, false)
   where id = p_qr_id and active is distinct from coalesce(p_live, false);
  if not found and not exists (select 1 from public.form_payment_qrs where id = p_qr_id) then
    raise exception 'Unknown QR';
  end if;
end;
$$;

-- get_order_form(): as before (20261123120100), but with the QR whose turn it is, and all live ones
create or replace function public.get_order_form()
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_email text := public.student_email();
  v_round public.form_rounds;
  v_team_only_hidden boolean := false;
  v_qr    jsonb := public.form_qr_now();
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
    -- the QR to pay to now (one at a time, in turn), and every live one in order for "try another QR"
    'qr', v_qr -> 'qr',
    'qrs', v_qr -> 'qrs',
    'qr_index', v_qr -> 'index',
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

revoke all on function public.form_qr_cycle_reset(), public.form_qr_slot(integer, integer), public.form_qr_now(),
  public.get_payment_qrs(), public.form_admin_set_qr_live(uuid, boolean), public.get_order_form() from public, anon;
grant execute on function public.form_qr_slot(integer, integer), public.get_payment_qrs(),
  public.form_admin_set_qr_live(uuid, boolean), public.get_order_form() to authenticated;
