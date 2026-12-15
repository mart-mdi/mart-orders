-- MART's choice (2026-12-15): MDI alumni accounts (@mandevian.com) may sign in to the order form and
-- order like a student, as @mdi.ac.in accounts do. Only who counts as a student changes:
-- is_mdi_email() is unchanged, so MART team members (other than super admins) and what the
-- activity log shows are still @mdi.ac.in only, and a @mandevian.com account gets no MART Orders access.

-- the email domains whose Google accounts may order (students and alumni)
create or replace function public.is_student_email(e text)
returns boolean
language sql immutable set search_path = ''
as $$
  select lower(btrim(coalesce(e, ''))) like '%@mdi.ac.in'
      or lower(btrim(coalesce(e, ''))) like '%@mandevian.com'
$$;

-- sign-up: as in 20261212120000_form_guests.sql, with @mandevian.com accounts too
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
  if not public.is_student_email(v_email)
     and not public.is_form_guest(v_email)
     and not exists (select 1 from public.members m where m.active and m.email = v_email) then
    raise exception 'Only @mdi.ac.in or @mandevian.com Google accounts can sign in (% is not one)', coalesce(new.email, '(no email)')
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

-- a student = a signed-in @mdi.ac.in or @mandevian.com Google account, or a form guest
create or replace function public.student_email()
returns text
language sql stable security definer set search_path = ''
as $$
  select e from (select public.signed_in_email() as e) x
   where auth.uid() is not null and (public.is_student_email(e) or public.is_form_guest(e));
$$;
