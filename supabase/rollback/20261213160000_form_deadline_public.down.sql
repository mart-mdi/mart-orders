-- Undo 20261213160000_form_deadline_public.sql: signed-in users only again
revoke execute on function public.form_deadline() from anon;
