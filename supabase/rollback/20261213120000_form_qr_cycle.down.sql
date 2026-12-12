-- Undo 20261213120000_form_qr_cycle: back to one live QR at a time, shown to everyone.
-- QRs stored only as a UPI link (no image) can't be kept: they are removed. If more than one QR is
-- live, only the first in order stays live.

drop function if exists public.get_payment_qrs();
drop function if exists public.form_admin_set_qr_live(uuid, boolean);
drop trigger if exists form_qrs_cycle_reset on public.form_payment_qrs;
drop function if exists public.form_qr_cycle_reset();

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

drop function if exists public.form_qr_now();
drop function if exists public.form_qr_slot(integer, integer);
drop table if exists public.form_qr_cycle;

delete from public.form_payment_qrs where image_path is null;
update public.form_payment_qrs set active = false
 where active and id <> (select q.id from public.form_payment_qrs q where q.active order by q.sort_order, q.created_at, q.id limit 1);
alter table public.form_payment_qrs drop constraint if exists form_qrs_image_or_link;
alter table public.form_payment_qrs alter column image_path set not null;
alter table public.form_payment_qrs drop column if exists upi_uri, drop column if exists sort_order;
create unique index form_qrs_one_active_idx on public.form_payment_qrs (active) where active;

revoke all on function public.get_order_form() from public, anon;
grant execute on function public.get_order_form() to authenticated;
