-- MART's choice (2026-12-14): a form admin may set the member price outright per full price in the round
-- (e.g. 1299 -> 999), in the Admin discount box; a full price without one uses the percentage as before.
-- The page shows the % off from the two prices. Everything else as in 20261214140000_form_discount_items.sql.

comment on column public.form_rounds.discount_max_items is
  'Listed emails get the discount on at most this many items per order (they may still order item_cap items)';

alter table public.form_rounds
  add column if not exists discount_prices jsonb not null default '{}'::jsonb
    check (jsonb_typeof(discount_prices) = 'object');
comment on column public.form_rounds.discount_prices is
  'Member prices set outright: {"full price": member price}, e.g. {"1299": 999}; other prices use discount_pct';

-- what a listed student pays for an item at p_price (p_pct = 0: not listed, the full price)
create or replace function public.form_member_price(p_campaign_id uuid, p_price integer, p_pct integer)
returns integer
language sql stable set search_path = ''
as $$
  select case when coalesce(p_pct, 0) <= 0 then p_price
              else least(p_price, coalesce(
                     (select (r.discount_prices ->> p_price::text)::integer from public.form_rounds r
                       where r.campaign_id = p_campaign_id),
                     public.form_price(p_price, p_pct))) end
$$;

create or replace function public.get_order_form()
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_email text := public.student_email();
  v_round public.form_rounds;
  v_team_only_hidden boolean := false;
  v_pct integer := 0;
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
  -- on the round's discount list: price_inr is the member price (a set member price, else the percentage),
  -- list_price_inr the full price;
  -- the member price is for at most discount_items items per order (the dearest ones)
  v_pct := public.form_discount_pct(v_round.campaign_id);

  -- prefill: the student's last details
  return jsonb_build_object(
    'round', case when v_round.campaign_id is null then null else (
      select jsonb_build_object(
        'campaign_id', c.id, 'title', coalesce(v_round.title, c.name), 'intro', v_round.intro,
        'item_cap', v_round.item_cap, 'student_batches', v_round.student_batches,
        'courses', v_round.courses, 'sections', v_round.sections,
        'print_batches', v_round.print_batches, 'name_max', v_round.name_max,
        'team_only', v_round.team_only, 'discount_pct', v_pct,
        'discount_items', case when v_pct > 0 then v_round.discount_max_items end)
        from public.campaigns c where c.id = v_round.campaign_id) end,
    'products', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', p.id, 'name', p.name, 'colour', p.colour,
               'price_inr', public.form_member_price(v_round.campaign_id, p.price_inr, v_pct), 'list_price_inr', p.price_inr,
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
  v_pct     integer;
  v_n_disc  integer;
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
  -- on the round's discount list (checked here, from the signed-in email, never from the page)
  v_pct := public.form_discount_pct(p_campaign_id);
  -- how many items get the member price: the ones with the biggest discount, then the earliest
  v_n_disc := case when v_pct > 0 then v_round.discount_max_items else 0 end;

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
  -- the student's own batch: one of the round's, No batch, or another PG'NN (as for the printed batch)
  v_batch := public.form_print_batch(v_batch, v_round.student_batches);
  if v_batch is null then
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
  end loop;

  -- total: the member price on the v_n_disc items with the biggest discount (earliest first), the rest in full
  select coalesce(sum(case when y.rn <= v_n_disc then public.form_member_price(p_campaign_id, y.price_inr, v_pct) else y.price_inr end), 0)
    into v_total
    from (select p.price_inr,
                 row_number() over (order by p.price_inr - public.form_member_price(p_campaign_id, p.price_inr, v_pct) desc, x.ord) as rn
            from jsonb_array_elements(p_items) with ordinality as x(value, ord)
            join public.products p on p.id::text = x.value ->> 'product_id') y;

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
                                  source_timestamp, source_slot, form_order_id, price_inr)
  select p_campaign_id, v_buyer.id, y.id,
         case when upper(btrim(y.value ->> 'size')) = any (y.sizes) then upper(btrim(y.value ->> 'size'))
              else btrim(y.value ->> 'size') end,
         nullif(upper(regexp_replace(btrim(coalesce(y.value ->> 'print_name', '')), '\s+', ' ', 'g')), ''),
         public.form_print_batch(y.value ->> 'print_batch', v_round.print_batches), v_now, y.ord, v_order,
         case when y.rn <= v_n_disc then public.form_member_price(p_campaign_id, y.price_inr, v_pct) end
    from (select x.value, x.ord, p.id, p.sizes, p.price_inr,
                 row_number() over (order by p.price_inr - public.form_member_price(p_campaign_id, p.price_inr, v_pct) desc, x.ord) as rn
            from jsonb_array_elements(p_items) with ordinality as x(value, ord)
            join public.products p on p.id::text = x.value ->> 'product_id') y;

  return jsonb_build_object('order_id', v_order, 'items', v_n, 'total_inr', v_total, 'submitted_at', v_now);
end;
$$;

create or replace function public.form_admin_discounts(p_campaign_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not public.is_form_admin() then
    raise exception 'Only form admins can do this' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'pct', coalesce((select r.discount_pct from public.form_rounds r where r.campaign_id = p_campaign_id), 10),
    'prices', coalesce((select r.discount_prices from public.form_rounds r where r.campaign_id = p_campaign_id), '{}'::jsonb),
    'max_items', coalesce((select r.discount_max_items from public.form_rounds r where r.campaign_id = p_campaign_id), 2),
    'emails', coalesce((select jsonb_agg(d.email order by d.email) from public.form_discounts d
                         where d.campaign_id = p_campaign_id), '[]'::jsonb));
end;
$$;

drop function if exists public.form_admin_set_discounts(uuid, integer, text[], integer);
create or replace function public.form_admin_set_discounts(
  p_campaign_id uuid, p_pct integer, p_emails text[], p_max_items integer, p_prices jsonb)
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_emails text[];
  v_bad    text;
  v_prices jsonb := coalesce(p_prices, '{}'::jsonb);
  v_key    text;
  v_val    jsonb;
begin
  if not public.is_form_admin() then
    raise exception 'Only form admins can do this' using errcode = '42501';
  end if;
  if public.campaign_locked(p_campaign_id) then
    raise exception 'This sales round is locked in MART Orders' using errcode = '42501';
  end if;
  if p_pct is null or p_pct < 1 or p_pct > 90 then
    raise exception 'The discount must be between 1%% and 90%%' using errcode = '22023';
  end if;
  if p_max_items is null or p_max_items < 1 or p_max_items > 6 then
    raise exception 'Discounted items per order must be between 1 and 6' using errcode = '22023';
  end if;
  -- member prices: {"full price": member price}, e.g. {"1299": 999}; a full price not listed uses the percentage
  if jsonb_typeof(v_prices) <> 'object' then
    raise exception 'Member prices must be a list of full price -> member price' using errcode = '22023';
  end if;
  for v_key, v_val in select k, v from jsonb_each(v_prices) as j(k, v) loop
    -- checked one step at a time, so a bad value gets this message (not a cast error)
    if v_key !~ '^[1-9][0-9]{0,5}$' or jsonb_typeof(v_val) <> 'number' or v_val::text !~ '^[1-9][0-9]{0,5}$' then
      raise exception 'The member price for ₹% must be a whole number of rupees below ₹%', v_key, v_key using errcode = '22023';
    end if;
    if v_val::text::integer >= v_key::integer then
      raise exception 'The member price for ₹% must be a whole number of rupees below ₹%', v_key, v_key using errcode = '22023';
    end if;
  end loop;
  select coalesce(array_agg(distinct e order by e), '{}') into v_emails
    from (select lower(btrim(x)) as e from unnest(coalesce(p_emails, '{}')) x) s where e <> '';
  select e into v_bad from unnest(v_emails) e where e !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' limit 1;
  if v_bad is not null then
    raise exception 'Not an email ID: %', v_bad using errcode = '22023';
  end if;
  if cardinality(v_emails) > 500 then
    raise exception 'At most 500 emails' using errcode = '22023';
  end if;
  insert into public.form_rounds (campaign_id, discount_pct, discount_max_items, discount_prices)
  values (p_campaign_id, p_pct, p_max_items, v_prices)
  on conflict (campaign_id) do update set discount_pct = excluded.discount_pct, discount_max_items = excluded.discount_max_items,
                                          discount_prices = excluded.discount_prices;
  delete from public.form_discounts where campaign_id = p_campaign_id and not (email = any (v_emails));
  insert into public.form_discounts (campaign_id, email)
  select p_campaign_id, e from unnest(v_emails) e
  on conflict do nothing;
  return cardinality(v_emails);
end;
$$;

revoke all on function public.form_member_price(uuid, integer, integer),
  public.form_admin_set_discounts(uuid, integer, text[], integer, jsonb) from public, anon, authenticated;
grant execute on function public.form_admin_set_discounts(uuid, integer, text[], integer, jsonb) to authenticated;
