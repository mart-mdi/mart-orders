-- Undo 20261206120000_form_qr_rotation.sql: back to one live QR at a time, no removing.
-- The QR kept live is the newest one made live by hand (or, with none, the newest active one).
drop trigger if exists form_qrs_defaults on public.form_payment_qrs;
drop trigger if exists form_qrs_pinned_max_two on public.form_payment_qrs;
drop function if exists public.form_admin_set_qr_random(boolean);
drop function if exists public.form_admin_set_qr_live(uuid, boolean);
drop function if exists public.form_admin_remove_qr(uuid);
drop function if exists public.form_qrs_for_me();
drop function if exists public.form_qr_sync();
drop function if exists public.form_qr_defaults();
drop function if exists public.form_qr_pinned_max_two();

with keep as (
  select id from public.form_payment_qrs
   where active and removed_at is null
   order by pinned desc, activated_at desc nulls last, created_at desc
   limit 1)
update public.form_payment_qrs q set active = (q.id in (select id from keep))
 where q.active is distinct from (q.id in (select id from keep));
create unique index form_qrs_one_active_idx on public.form_payment_qrs (active) where active;

create or replace function public.get_order_form()
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_email text := public.student_email();
  v_round public.form_rounds;
  v_team_only_hidden boolean := false;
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
    'qr', (select jsonb_build_object('id', q.id, 'payee_name', q.payee_name, 'upi_id', q.upi_id,
                                     'image_path', q.image_path)
             from public.form_payment_qrs q where q.active),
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
    'qrs', coalesce((select jsonb_agg(to_jsonb(q) order by q.created_at desc) from public.form_payment_qrs q), '[]'::jsonb)
  );
end;
$$;

create or replace function public.form_admin_set_active_qr(p_qr_id uuid)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if not public.is_form_admin() then
    raise exception 'Only form admins can do this' using errcode = '42501';
  end if;
  update public.form_payment_qrs set active = false where active and id is distinct from p_qr_id;
  if p_qr_id is not null then
    update public.form_payment_qrs set active = true where id = p_qr_id;
    if not found then raise exception 'Unknown QR'; end if;
  end if;
end;
$$;

drop function if exists public.form_qr_random();
drop table if exists public.form_settings;
alter table public.form_payment_qrs drop column if exists pinned, drop column if exists removed_at;

revoke all on function public.get_order_form(), public.form_admin_state(), public.form_admin_set_active_qr(uuid) from public, anon;
grant execute on function public.get_order_form(), public.form_admin_state(), public.form_admin_set_active_qr(uuid) to authenticated;
