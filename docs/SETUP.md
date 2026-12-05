# Setup (one time, MART)

MART's own copy (2026-12): GitHub `mart-mdi`, its own Supabase project and Google Cloud project.
Wherever this says `PROJECT-REF`, use MART's Supabase project ref (the part before `.supabase.co`).

These steps need account access, so the code does not do them. Do them in this order.

## 1. Apply the database migrations

Either with the Supabase CLI:

```sh
npx supabase login
npx supabase link --project-ref PROJECT-REF
npx supabase db push
```

or paste each file in `supabase/migrations/` into **SQL Editor** in filename order and run it.

`20261119120500_first_main_admin.sql` makes MART's first super admin (set the email there before
running it). Everyone else is
added from the **Team & roles** tab in the app (super admin and admins only). Only `@mdi.ac.in`
emails can be added, except **backup super admins**: a super admin can add a personal Google
email with the Super admin role. Those rows are hidden from everyone but super admins. To sign in,
the backup person taps "Use another account" on the Google screen.

> The sign-up check is a trigger on `auth.users` (`enforce_member_signup`). If Supabase ever
> refuses triggers on the auth schema, use **Authentication → Hooks → Before User Created**
> instead. [unsourced: depends on Supabase policy at the time]

## 2. Google sign-in

Guide: https://supabase.com/docs/guides/auth/social-login/auth-google

1. Google Cloud Console → APIs & Services → Credentials → **Create OAuth client ID** → Web application.
   Use MART's existing "MART order form" client (the order form uses the same one).
   - Authorized JavaScript origins: `https://mart-mdi.github.io`, `http://localhost:5173`, `http://localhost:5174`
   - Authorized redirect URI: `https://PROJECT-REF.supabase.co/auth/v1/callback`
   - OAuth consent screen: "Internal" if the project is in the mdi.ac.in Google Workspace
     (only MDI accounts can then sign in at all), otherwise "External".
2. Supabase → Authentication → Sign In / Providers → **Google**: enable, paste client ID and secret.
3. Supabase → Authentication → URL Configuration:
   - Site URL: `https://mart-mdi.github.io/mart-orders/`
   - Redirect URLs: `https://mart-mdi.github.io/mart-orders/**`, `https://mart-mdi.github.io/mart-order-form/**`,
     `http://localhost:5173/**` and `http://localhost:5174/**`

Anyone not on the Team list is refused at sign-up by the database, and sees nothing even if
they already have an account.

## 3. GitHub Pages

GitHub Pages on a **private** repo needs a paid GitHub plan (Pro / Team); on GitHub Free it
works only for public repos. Source: https://docs.github.com/en/pages/getting-started-with-github-pages/about-github-pages
Options: upgrade, or make the repo public (the code has no secrets and no student data; the
publishable key is meant to be public and row-level security protects the data).

Then:
1. Repo → Settings → Pages → Source: **GitHub Actions**.
2. Repo → Settings → Secrets and variables → Actions → **Variables** tab → add
   `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` (values from `.env.example`).
3. Push to `master` (or run "Deploy to GitHub Pages" by hand). The site appears at
   https://mart-mdi.github.io/mart-orders/

## 4. Keep-awake

`.github/workflows/keepalive.yml` calls the database's `ping()` every Monday, using the same
two variables. Nothing else to do once step 3 is done. Run it once by hand to check it.

## 5. The order form (repo `mart-mdi/mart-order-form`)

Same Supabase project. In that repo's Actions variables set `VITE_SUPABASE_URL` and
`VITE_SUPABASE_PUBLISHABLE_KEY` to this project's values, keep `VITE_GOOGLE_CLIENT_ID` (MART's), and
run its deploy. Then in MART Orders → Roles & permissions → **Order form**, add the form admins.

## 6. First round

MART starts with no sales rounds or products. Products → **New sales round** (e.g. "Winter Hoodies
2026") → add its products (colour names the order form knows: Black, Sage Green, Navy, Plum).
On the order form's Admin page: show the products, pick the Winter Hoodies theme, add a payment QR,
open the round.

## 7. First import (only if orders come from a Google Form)

Sign in → **Import CSV** → in Google Sheets use File → Download → Comma-separated values →
drop the file in. Check the "Needs a look" rows, then Import.
For the 2026 batch file the importer finds **1,008 shirts** in 647 responses. The form's
"Total" column adds to 1,011; the 3 extra are typos in three responses (amount paid matches
the shirts found), which the preview lists.
