-- Rollback of 20261215140000_form_student_domains.sql: @mdi.ac.in accounts (and form guests) only again.
-- @mandevian.com accounts that already signed up stay in auth.users but are no longer students.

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

create or replace function public.student_email()
returns text
language sql stable security definer set search_path = ''
as $$
  select e from (select public.signed_in_email() as e) x
   where auth.uid() is not null and (public.is_mdi_email(e) or public.is_form_guest(e));
$$;

drop function if exists public.is_student_email(text);
