-- QR rotation (Oliver, 2026-12-12). Form admins pick which QRs rotate and in what order. The live QR
-- moves to the next one after 10 orders each in round 1, then 5 each from round 2 on (round 2, 3, ...
-- keep cycling at 5). An order counts towards the live QR when it was paid to that QR after it went
-- live. Students whose QR doesn't work can switch to another QR in the rotation; submit_order accepts
-- any QR in the rotation, and the order records which one they paid.

alter table public.form_payment_qrs add column rotation_pos integer check (rotation_pos > 0);
create unique index form_qrs_rotation_pos_idx on public.form_payment_qrs (rotation_pos) where rotation_pos is not null;

create table public.form_qr_rotation (
  one    boolean primary key default true check (one),
  round  integer not null default 1 check (round > 0)
);
insert into public.form_qr_rotation default values;
alter table public.form_qr_rotation enable row level security;   -- read and changed only through the functions below
revoke all on public.form_qr_rotation from anon, authenticated;

-- orders per QR before the next one goes live
create or replace function public.form_qr_cap(p_round integer)
returns integer language sql immutable set search_path = ''
as $$ select case when p_round <= 1 then 10 else 5 end $$;

-- after each form order: if the live QR in the rotation has had its share, the next one goes live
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
    update public.form_qr_rotation set round = round + 1;
    select q.id into v_next from public.form_payment_qrs q
     where q.rotation_pos is not null order by q.rotation_pos limit 1;
  end if;
  update public.form_payment_qrs set active = false where active and id <> v_next;
  update public.form_payment_qrs set active = true, activated_at = now() where id = v_next;   -- now: its count starts here
  return null;
end;
$$;
revoke all on function public.form_qr_rotate() from public, anon, authenticated;
create trigger form_orders_qr_rotate after insert on public.form_orders
  for each row execute function public.form_qr_rotate();

-- form admins: the QRs that rotate, in order (empty = no rotation). If the live QR is still in the
-- list, it stays live and the round carries on; otherwise rotation starts again: round 1, first one live.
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
    update public.form_qr_rotation set round = 1;
    update public.form_payment_qrs set active = false where active and id <> p_ids[1];
    update public.form_payment_qrs set active = true, activated_at = now() where id = p_ids[1];
  end if;
end;
$$;

-- form admins: where the rotation stands
create or replace function public.form_admin_qr_rotation()
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_round integer;
begin
  if not public.is_form_admin() then
    raise exception 'Only form admins can do this' using errcode = '42501';
  end if;
  select r.round into v_round from public.form_qr_rotation r;
  return jsonb_build_object(
    'round', v_round,
    'cap', public.form_qr_cap(v_round),
    'used', (select count(*) from public.form_orders o join public.form_payment_qrs q on q.id = o.qr_id
              where q.active and o.created_at >= q.activated_at));
end;
$$;

-- students: the other QRs in the rotation, next ones first, for "this QR doesn't work"
create or replace function public.form_other_qrs()
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_pos integer := (select q.rotation_pos from public.form_payment_qrs q where q.active);
begin
  if public.student_email() is null and not public.is_form_admin() and public.my_role() is null then
    raise exception 'Sign in with your @mdi.ac.in Google account' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', q.id, 'payee_name', q.payee_name, 'upi_id', q.upi_id,
                                        'image_path', q.image_path)
                     order by (q.rotation_pos <= coalesce(v_pos, 0)), q.rotation_pos)
      from public.form_payment_qrs q
     where q.rotation_pos is not null and not q.active), '[]'::jsonb);
end;
$$;

revoke all on function public.form_admin_set_qr_rotation(uuid[]), public.form_admin_qr_rotation(),
  public.form_other_qrs() from public, anon;
grant execute on function public.form_admin_set_qr_rotation(uuid[]), public.form_admin_qr_rotation(),
  public.form_other_qrs() to authenticated;

-- submit_order: as in 20261210120000_form_batch_options.sql, plus any QR in the rotation
create or replace function public.submit_order(
  p_campaign_id uuid, p_details jsonb, p_items jsonb, p_payment jsonb)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_uid     uuid := auth.uid();
  v_email   text := public.student_email();
  v_now     timestamptz := now();
  v_round   public.form_rounds;
  v_name    text := btrim(coalesce(p_details ->> 'name', ''));
  v_phone   text := regexp_replace(coalesce(p_details ->> 'phone', ''), '[\s-]', '', 'g');
  v_roll    text := upper(btrim(coalesce(p_details ->> 'roll_no', '')));
  v_batch   text := btrim(coalesce(p_details ->> 'batch', ''));
  v_course  text := btrim(coalesce(p_details ->> 'course', ''));
  v_section text := btrim(coalesce(p_details ->> 'section', ''));
  v_txn     text := upper(btrim(coalesce(p_payment ->> 'txn_id', '')));
  v_shot    text := btrim(coalesce(p_payment ->> 'screenshot_path', ''));
  v_qr      public.form_payment_qrs;
  v_buyer   public.buyers;
  v_n       integer;
  v_total   integer := 0;
  v_order   uuid;
  v_payment uuid;
  v_item    record;
  v_product public.products;
  v_custom  boolean;
  v_size    text;
  v_print   text;
  v_waiting integer;
begin
  if v_email is null then
    raise exception 'Sign in with your @mdi.ac.in Google account' using errcode = '42501';
  end if;
  -- one order at a time per student (a double tap can't save twice)
  perform pg_advisory_xact_lock(hashtext('submit_order:' || v_uid::text));

  -- round
  select r.* into v_round from public.form_rounds r join public.campaigns c on c.id = r.campaign_id
   where r.campaign_id = p_campaign_id and r.is_open and not c.locked;
  if v_round.campaign_id is null then
    raise exception 'Orders for this round are closed' using errcode = '22023';
  end if;
  if v_round.team_only and public.my_role() is null then
    raise exception 'This round is for the MART team only' using errcode = '42501';
  end if;

  -- d. orders still waiting for a payment check in this round
  select count(*) into v_waiting
    from public.form_orders fo join public.payments p on p.id = fo.payment_id
   where fo.user_id = v_uid and fo.campaign_id = p_campaign_id and p.status = 'unchecked';
  if v_waiting >= 3 then
    raise exception 'You already have 3 orders waiting for MART to check the payment. Wait for those, or contact MART.'
      using errcode = '22023';
  end if;

  -- student details
  if length(v_name) < 2 or length(v_name) > 80 then
    raise exception 'Enter your full name' using errcode = '22023';
  end if;
  v_phone := regexp_replace(v_phone, '^(\+91|91|0)(?=\d{10}$)', '');
  if v_phone !~ '^[6-9][0-9]{9}$' then
    raise exception 'Enter a 10-digit Indian mobile number' using errcode = '22023';
  end if;
  if v_roll !~ '^[A-Z0-9][A-Z0-9/_-]{2,19}$' then
    raise exception 'Enter your roll number (letters, digits, - or /)' using errcode = '22023';
  end if;
  if not (v_batch = any (v_round.student_batches)) then
    raise exception 'Pick your batch' using errcode = '22023';
  end if;
  if not (v_course = any (v_round.courses)) then
    raise exception 'Pick your course' using errcode = '22023';
  end if;
  if not (v_section = any (v_round.sections)) then
    raise exception 'Pick your section' using errcode = '22023';
  end if;

  -- items
  if jsonb_typeof(p_items) <> 'array' then
    raise exception 'No items in the order' using errcode = '22023';
  end if;
  v_n := jsonb_array_length(p_items);
  if v_n < 1 then raise exception 'Add at least one item' using errcode = '22023'; end if;
  if v_n > least(v_round.item_cap, 6) then
    raise exception 'At most % items per order', least(v_round.item_cap, 6) using errcode = '22023';
  end if;

  for v_item in
    select x.ord, x.value ->> 'product_id' as product_id, btrim(coalesce(x.value ->> 'size', '')) as size,
           nullif(btrim(coalesce(x.value ->> 'print_name', '')), '') as print_name,
           btrim(coalesce(x.value ->> 'print_batch', '')) as print_batch
      from jsonb_array_elements(p_items) with ordinality as x(value, ord)
  loop
    select p.* into v_product
      from public.products p join public.form_products fp on fp.product_id = p.id
     where p.id::text = v_item.product_id and p.campaign_id = p_campaign_id and fp.shown;
    if v_product.id is null then
      raise exception 'Item %: this product is not on the form', v_item.ord using errcode = '22023';
    end if;
    select fp.allow_custom_size into v_custom from public.form_products fp where fp.product_id = v_product.id;
    v_size := v_item.size;
    if upper(v_size) = any (v_product.sizes) then
      v_size := upper(v_size);
    elsif not (v_custom and length(v_size) between 2 and 40 and v_size ~ '^[A-Za-z0-9 ./"''-]+$') then
      raise exception 'Item %: pick a size from the list', v_item.ord using errcode = '22023';
    end if;
    if public.form_print_batch(v_item.print_batch, v_round.print_batches) is null then
      raise exception 'Item %: pick the batch to print', v_item.ord using errcode = '22023';
    end if;
    if v_item.print_name is not null then
      v_print := upper(regexp_replace(v_item.print_name, '\s+', ' ', 'g'));
      if length(v_print) > v_round.name_max or v_print !~ '^[A-Z][A-Z .''-]*$' then
        raise exception 'Item %: name on the back can have letters, spaces, . '' - (max %)',
          v_item.ord, v_round.name_max using errcode = '22023';
      end if;
    end if;
    v_total := v_total + v_product.price_inr;
  end loop;

  -- payment
  select q.* into v_qr from public.form_payment_qrs q
   where q.id::text = (p_payment ->> 'qr_id')
     and (q.active or q.deactivated_at > v_now - interval '2 hours' or q.rotation_pos is not null);
  if v_qr.id is null then
    raise exception 'That payment QR is no longer in use. Reload the page and pay to the new QR.' using errcode = '22023';
  end if;
  if v_txn !~ '^[A-Z0-9]{6,35}$' then
    raise exception 'Enter the UPI transaction ID (UTR) from your payment app' using errcode = '22023';
  end if;
  -- c. everyone submitting this transaction ID waits here, so only one of them can save it
  perform pg_advisory_xact_lock(hashtext('submit_order:txn:' || v_txn));
  if exists (select 1 from public.payments p where upper(p.txn_id) = v_txn) then
    raise exception 'This transaction ID is already used for an order' using errcode = '23505';
  end if;
  if v_shot = '' or split_part(v_shot, '/', 1) <> v_uid::text
     or not exists (select 1 from storage.objects o where o.bucket_id = 'payment-screenshots' and o.name = v_shot) then
    raise exception 'Upload the payment screenshot' using errcode = '22023';
  end if;

  -- b. student record: one per roll number
  select b.* into v_buyer from public.buyers b where b.roll_no = v_roll for update;
  if v_buyer.id is null then
    if exists (select 1 from public.buyers b where b.user_id = v_uid) then
      raise exception 'Your account already ordered with another roll number. Contact MART to change it.'
        using errcode = '42501';
    end if;
    insert into public.buyers (roll_no, name, email, phone, batch, course, section, user_id)
    values (v_roll, v_name, v_email, v_phone, v_batch, v_course, v_section, v_uid)
    returning * into v_buyer;
  else
    -- coalesce: with no account linked, "user_id = me" is null, which must count as "no"
    if not coalesce(v_buyer.user_id = v_uid
                    or (v_buyer.user_id is null and v_buyer.email is not null and lower(btrim(v_buyer.email)) = v_email),
                    false) then
      raise exception 'Roll number % is already on file with a different email. Check it, or ask MART to link it to your account.', v_roll
        using errcode = '42501';
    end if;
    if exists (select 1 from public.buyers b where b.user_id = v_uid and b.id <> v_buyer.id) then
      raise exception 'Your account already ordered with another roll number. Contact MART to change it.'
        using errcode = '42501';
    end if;
    update public.buyers
       set user_id = v_uid, name = v_name, phone = v_phone,
           batch = v_batch, course = v_course, section = v_section
     where id = v_buyer.id;
  end if;

  insert into public.payments (campaign_id, buyer_id, source_timestamp, paid_to, amount_paid, txn_id,
                               screenshot_path, created_by)
  values (p_campaign_id, v_buyer.id, v_now, v_qr.payee_name, v_total, v_txn, v_shot, v_uid)
  returning id into v_payment;

  insert into public.form_orders (campaign_id, buyer_id, user_id, email, submitted_at, item_count,
                                  total_inr, qr_id, payment_id)
  values (p_campaign_id, v_buyer.id, v_uid, v_email, v_now, v_n, v_total, v_qr.id, v_payment)
  returning id into v_order;

  insert into public.order_items (campaign_id, buyer_id, product_id, size, print_name, batch,
                                  source_timestamp, source_slot, form_order_id)
  select p_campaign_id, v_buyer.id, p.id,
         case when upper(btrim(x.value ->> 'size')) = any (p.sizes) then upper(btrim(x.value ->> 'size'))
              else btrim(x.value ->> 'size') end,
         nullif(upper(regexp_replace(btrim(coalesce(x.value ->> 'print_name', '')), '\s+', ' ', 'g')), ''),
         public.form_print_batch(x.value ->> 'print_batch', v_round.print_batches), v_now, x.ord, v_order
    from jsonb_array_elements(p_items) with ordinality as x(value, ord)
    join public.products p on p.id::text = x.value ->> 'product_id';

  return jsonb_build_object('order_id', v_order, 'items', v_n, 'total_inr', v_total, 'submitted_at', v_now);
end;
$$;
