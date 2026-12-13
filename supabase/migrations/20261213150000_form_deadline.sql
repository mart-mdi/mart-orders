-- Order deadline (2026-12-13): a round can have a closing time, set by form admins in the order
-- form's Admin page. The form shows a countdown to it (days, hours, minutes, seconds). It is
-- for display only: the form stays open until a form admin closes it.

alter table public.form_rounds add column closes_at timestamptz;

-- The open round's deadline, for the countdown (null = none set, or no round the caller can see).
-- A MART-team-only round's deadline is shown to MART team members only, like the round itself.
create or replace function public.form_deadline()
returns timestamptz
language sql stable security definer set search_path = ''
as $$
  select r.closes_at
    from public.form_rounds r join public.campaigns c on c.id = r.campaign_id
   where r.is_open and not c.locked
     and (not r.team_only or public.my_role() is not null)
   limit 1;
$$;

revoke all on function public.form_deadline() from public, anon;
grant execute on function public.form_deadline() to authenticated;
