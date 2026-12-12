-- Up to 5 order-form admins (Oliver, 2026-12-12), was 2. The function keeps its old name so the
-- trigger and grants on it stay as they are.
create or replace function public.form_admins_max_two()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if (select count(*) from public.form_admins) > 5 then
    raise exception 'The order form has at most 5 form admins. Remove one first.';
  end if;
  return null;
end;
$$;
