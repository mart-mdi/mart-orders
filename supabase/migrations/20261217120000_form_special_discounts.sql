-- MART's choice (2026-12-17): a special discount for one person, e.g. ₹100 off per item on up to 2 items.
-- A form admin adds the email, the ₹ off per item, the item limit and an optional note in the form's
-- Admin page. Whoever signs in with that email sees and pays the lower price; the database decides, as
-- for the member discount. It replaces the member price for that person (the admin sets the amount),
-- counts its own items across all their orders in the round, and after the limit they pay in full.
--   order_items.special_off_inr: ₹ taken off an item by a special discount (null = none); price_inr is
--   still what the item cost, so MART Orders' Payments page expects the right amount.
-- get_order_form() and submit_order() as in 20261216120000_form_address.sql, except for the prices.

create table public.form_special_discounts (
  campaign_id uuid not null references public.campaigns (id) on delete cascade,
  email       text not null check (email = lower(btrim(email)) and email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  off_inr     integer not null check (off_inr between 1 and 100000),
  max_items   integer not null check (max_items between 1 and 6),
  note        text check (note is null or length(note) between 1 and 200),
  added_by    uuid default auth.uid(),
  created_at  timestamptz not null default now(),
  primary key (campaign_id, email)
);
alter table public.form_special_discounts enable row level security;  -- no policies: only through the functions below
revoke all on public.form_special_discounts from anon, authenticated;

alter table public.order_items add column if not exists special_off_inr integer check (special_off_inr >= 0);
comment on column public.order_items.special_off_inr is
  '₹ taken off by a special per-person discount (form Admin); null = none. price_inr is what the item cost';

-- what a student pays for an item at p_price: a special discount (p_off ₹ off), else the member price
create or replace function public.form_item_price(p_campaign_id uuid, p_price integer, p_pct integer, p_off integer)
returns integer
language sql stable set search_path = ''
as $$
  select case when coalesce(p_off, 0) > 0 then greatest(p_price - p_off, 0)
              else public.form_member_price(p_campaign_id, p_price, p_pct) end
$$;

-- items the signed-in student already got at the member price in this round (not a special discount)
create or replace function public.form_discount_used(p_campaign_id uuid)
returns integer
language sql stable set search_path = ''
as $$
  select count(*)::integer
    from public.order_items i join public.form_orders o on o.id = i.form_order_id
   where o.campaign_id = p_campaign_id and o.user_id = auth.uid()
     and i.price_inr is not null and i.special_off_inr is null
$$;

-- items the signed-in student already got with their special discount in this round
create or replace function public.form_special_used(p_campaign_id uuid)
returns integer
language sql stable set search_path = ''
as $$
  select count(*)::integer
    from public.order_items i join public.form_orders o on o.id = i.form_order_id
   where o.campaign_id = p_campaign_id and o.user_id = auth.uid() and i.special_off_inr is not null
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
  v_off integer;
  v_max integer;
  v_used integer;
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
  -- the member price is for discount_items more items: the round's limit less what this student already
  -- got at the member price in earlier orders (the dearest ones in the bag)
  v_pct := public.form_discount_pct(v_round.campaign_id);
  -- a special discount for this person (₹ off per item, form Admin) replaces the member price
  select s.off_inr, s.max_items into v_off, v_max from public.form_special_discounts s
   where s.campaign_id = v_round.campaign_id and s.email = v_email;
  v_off := coalesce(v_off, 0);
  if v_off > 0 then
    v_pct := 0;
    v_used := public.form_special_used(v_round.campaign_id);
  else
    v_max := v_round.discount_max_items;
    v_used := public.form_discount_used(v_round.campaign_id);
  end if;

  -- prefill: the student's last details
  return jsonb_build_object(
    'round', case when v_round.campaign_id is null then null else (
      select jsonb_build_object(
        'campaign_id', c.id, 'title', coalesce(v_round.title, c.name), 'intro', v_round.intro,
        'item_cap', v_round.item_cap, 'student_batches', v_round.student_batches,
        'courses', v_round.courses, 'sections', v_round.sections,
        'print_batches', v_round.print_batches, 'name_max', v_round.name_max,
        'team_only', v_round.team_only, 'discount_pct', v_pct, 'special_off_inr', nullif(v_off, 0),
        'discount_items', case when v_pct > 0 or v_off > 0 then greatest(v_max - v_used, 0) end)
        from public.campaigns c where c.id = v_round.campaign_id) end,
    'products', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', p.id, 'name', p.name, 'colour', p.colour,
               'price_inr', public.form_item_price(v_round.campaign_id, p.price_inr, v_pct, v_off), 'list_price_inr', p.price_inr,
               'sizes', p.sizes, 'description', fp.description, 'photo_paths', fp.photo_paths,
               'allow_custom_size', fp.allow_custom_size)
             order by p.sort_order, p.name)
        from public.products p join public.form_products fp on fp.product_id = p.id
       where p.campaign_id = v_round.campaign_id and fp.shown), '[]'::jsonb),
    'qr', (select jsonb_build_object('id', q.id, 'payee_name', q.payee_name, 'upi_id', q.upi_id,
                                     'image_path', q.image_path)
             from public.form_payment_qrs q where q.active),
    'me', (select jsonb_build_object('name', b.name, 'phone', b.phone, 'roll_no', b.roll_no,
                                     'batch', b.batch, 'course', b.course, 'section', b.section,
                                     'address', b.address)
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
  -- optional delivery address (off-campus, Delhi NCR): one line, blank = none
  v_address text := nullif(btrim(regexp_replace(coalesce(p_details ->> 'address', ''), '\s*[\r\n]+\s*', ', ', 'g')), '');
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
  v_off     integer;
  v_max     integer;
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
  -- how many items get the member price: what is left of the round's limit after this student's earlier
  -- orders (the per-student lock above keeps two orders from both using it), the ones with the biggest
  -- discount, then the earliest
  -- a special discount for this person (₹ off per item) replaces the member price, on its own item limit
  select s.off_inr, s.max_items into v_off, v_max from public.form_special_discounts s
   where s.campaign_id = p_campaign_id and s.email = v_email;
  v_off := coalesce(v_off, 0);
  if v_off > 0 then v_pct := 0; end if;
  v_n_disc := case when v_off > 0 then greatest(v_max - public.form_special_used(p_campaign_id), 0)
                   when v_pct > 0 then greatest(v_round.discount_max_items - public.form_discount_used(p_campaign_id), 0)
                   else 0 end;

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
  if length(v_address) > 300 then
    raise exception 'Address: at most 300 characters' using errcode = '22023';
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
      -- any characters, like the form (numbers, # @ & ...); only control characters are refused
      if length(btrim(v_print)) > v_round.name_max or v_print ~ '[[:cntrl:]]' then
        raise exception 'Item %: name on the back can be at most % characters',
          v_item.ord, v_round.name_max using errcode = '22023';
      end if;
    end if;
  end loop;

  -- total: the member price on the v_n_disc items with the biggest discount (earliest first), the rest in full
  select coalesce(sum(case when y.rn <= v_n_disc then public.form_item_price(p_campaign_id, y.price_inr, v_pct, v_off) else y.price_inr end), 0)
    into v_total
    from (select p.price_inr,
                 row_number() over (order by p.price_inr - public.form_item_price(p_campaign_id, p.price_inr, v_pct, v_off) desc, x.ord) as rn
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
    insert into public.buyers (roll_no, name, email, phone, batch, course, section, user_id, address)
    values (v_roll, v_name, v_email, v_phone, v_batch, v_course, v_section, v_uid, v_address)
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
           batch = v_batch, course = v_course, section = v_section, address = v_address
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
                                  source_timestamp, source_slot, form_order_id, price_inr, special_off_inr)
  select p_campaign_id, v_buyer.id, y.id,
         case when upper(btrim(y.value ->> 'size')) = any (y.sizes) then upper(btrim(y.value ->> 'size'))
              else btrim(y.value ->> 'size') end,
         nullif(upper(regexp_replace(btrim(coalesce(y.value ->> 'print_name', '')), '\s+', ' ', 'g')), ''),
         public.form_print_batch(y.value ->> 'print_batch', v_round.print_batches), v_now, y.ord, v_order,
         case when y.rn <= v_n_disc then public.form_item_price(p_campaign_id, y.price_inr, v_pct, v_off) end,
         case when y.rn <= v_n_disc and v_off > 0 then y.price_inr - public.form_item_price(p_campaign_id, y.price_inr, v_pct, v_off) end
    from (select x.value, x.ord, p.id, p.sizes, p.price_inr,
                 row_number() over (order by p.price_inr - public.form_item_price(p_campaign_id, p.price_inr, v_pct, v_off) desc, x.ord) as rn
            from jsonb_array_elements(p_items) with ordinality as x(value, ord)
            join public.products p on p.id::text = x.value ->> 'product_id') y;

  return jsonb_build_object('order_id', v_order, 'items', v_n, 'total_inr', v_total, 'submitted_at', v_now);
end;
$$;


-- who changed it, in the activity log (like the member list)
create trigger form_special_discounts_audit after insert or update or delete on public.form_special_discounts
  for each row execute function public.audit_row();

-- form Admin: the round's special discounts
create or replace function public.form_admin_special_discounts(p_campaign_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not public.is_form_admin() then
    raise exception 'Only form admins can do this' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('email', s.email, 'off_inr', s.off_inr, 'max_items', s.max_items,
                                        'note', s.note) order by s.created_at)
      from public.form_special_discounts s where s.campaign_id = p_campaign_id), '[]'::jsonb);
end;
$$;

-- form Admin: add or change one person's special discount; p_off_inr null removes it
create or replace function public.form_admin_set_special_discount(
  p_campaign_id uuid, p_email text, p_off_inr integer, p_max_items integer, p_note text)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_note  text := nullif(btrim(coalesce(p_note, '')), '');
begin
  if not public.is_form_admin() then
    raise exception 'Only form admins can do this' using errcode = '42501';
  end if;
  if public.campaign_locked(p_campaign_id) then
    raise exception 'This sales round is locked in MART Orders' using errcode = '42501';
  end if;
  if p_off_inr is null then
    delete from public.form_special_discounts where campaign_id = p_campaign_id and email = v_email;
    return;
  end if;
  if v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then
    raise exception 'Not an email ID: %', v_email using errcode = '22023';
  end if;
  if p_off_inr < 1 or p_off_inr > 100000 then
    raise exception 'The discount must be a whole number of rupees, at least ₹1' using errcode = '22023';
  end if;
  if p_max_items is null or p_max_items < 1 or p_max_items > 6 then
    raise exception 'Discounted items must be between 1 and 6' using errcode = '22023';
  end if;
  if length(v_note) > 200 then
    raise exception 'Note: at most 200 characters' using errcode = '22023';
  end if;
  insert into public.form_special_discounts (campaign_id, email, off_inr, max_items, note)
  values (p_campaign_id, v_email, p_off_inr, p_max_items, v_note)
  on conflict (campaign_id, email) do update
    set off_inr = excluded.off_inr, max_items = excluded.max_items, note = excluded.note;
end;
$$;

revoke all on function public.form_item_price(uuid, integer, integer, integer), public.form_discount_used(uuid),
  public.form_special_used(uuid), public.form_admin_special_discounts(uuid),
  public.form_admin_set_special_discount(uuid, text, integer, integer, text) from public, anon, authenticated;
grant execute on function public.form_admin_special_discounts(uuid),
  public.form_admin_set_special_discount(uuid, text, integer, integer, text) to authenticated;
