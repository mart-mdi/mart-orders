-- The order deadline countdown also shows on the sign-in page, before anyone signs in, so
-- signed-out visitors may read it too (like form_look()). It is not secret: it is the open
-- round's closing time. A MART-team-only round's deadline still reads as null for them.

grant execute on function public.form_deadline() to anon;
