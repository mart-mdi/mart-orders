-- Undo 20261213150000_form_deadline.sql (the deadlines set are lost)
drop function if exists public.form_deadline();
alter table public.form_rounds drop column if exists closes_at;
