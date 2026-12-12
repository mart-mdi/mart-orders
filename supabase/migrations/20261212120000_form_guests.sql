-- Form guests: named non-MDI Google accounts that may sign in to the order form and order like a
-- student (e.g. a Gmail for payment-gateway testing). They get no MART Orders access: they are not
-- members, and is_mdi_email() (used for staff and the audit trail) is unchanged.
-- MART adds or removes them in the Supabase SQL editor:
--   insert into public.form_guests (email, note) values ('someone@gmail.com', 'Razorpay testing');
--   delete from public.form_guests where email = 'someone@gmail.com';

create table public.form_guests (
  email      text primary key check (email = lower(btrim(email)) and email like '_%@_%'),
  note       text,
  created_at timestamptz not null default now()
);
alter table public.form_guests enable row level security;  -- no policies: SQL editor only
revoke all on public.form_guests from anon, authenticated;

create or replace function public.is_form_guest(e text)
returns boolean
language sql stable security definer set search_path = ''
as $$ select exists (select 1 from public.form_guests g where g.email = lower(btrim(coalesce(e, '')))) $$;
revoke all on function public.is_form_guest(text) from public, anon, authenticated;

-- sign-up: as in 20261124120000_order_form_security.sql, plus form guests
create or replace function public.enforce_member_signup()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text := lower(btrim(coalesce(new.email, '')));
begin
  if coalesce(new.raw_app_meta_data ->> 'provider', '') <> 'google' then
    raise exception 'Sign in with Google (% tried another way)', coalesce(new.email, '(no email)')
      using errcode = '42501';
  end if;
  if not public.is_mdi_email(v_email)
     and not public.is_form_guest(v_email)
     and not exists (select 1 from public.members m where m.active and m.email = v_email) then
    raise exception 'Only @mdi.ac.in Google accounts can sign in (% is not one)', coalesce(new.email, '(no email)')
      using errcode = '42501';
  end if;
  -- team members: link and take the Google name (no-op for students and guests)
  update public.members
     set user_id = coalesce(user_id, new.id),
         display_name = coalesce(public.google_name(new.raw_user_meta_data), display_name)
   where email = v_email;
  return new;
end;
$$;
revoke all on function public.enforce_member_signup() from public, anon, authenticated;

-- a student = a signed-in @mdi.ac.in Google account, or a form guest
create or replace function public.student_email()
returns text
language sql stable security definer set search_path = ''
as $$
  select e from (select public.signed_in_email() as e) x
   where auth.uid() is not null and (public.is_mdi_email(e) or public.is_form_guest(e));
$$;
