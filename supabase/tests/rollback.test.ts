/**
 * The rollback files in supabase/rollback must undo their migration cleanly, so a bad go-live can be
 * reversed: apply up to the migration, run its rollback, check nothing is left, re-apply.
 */
import { PGlite } from '@electric-sql/pglite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
const ROOT = join(__dirname, '..', '..')
it('order-form migration rolls back and re-applies cleanly', async () => {
  const src = readFileSync(join(ROOT, 'supabase/tests/db.test.ts'), 'utf8')
  const stub = /const SUPABASE_STUB = `([\s\S]*?)`/.exec(src)![1]
  const db = new PGlite()
  await db.exec(stub)
  const mig = join(ROOT, 'supabase/migrations')
  const files = readdirSync(mig).filter((f) => f.endsWith('.sql')).sort().filter((f) => f <= '20261123120100_order_form.sql')
  for (const f of files) await db.exec(readFileSync(join(mig, f), 'utf8'))
  const pcBefore = (await db.query<{ d: string }>(`select pg_get_functiondef('public.payment_checked()'::regprocedure) d`)).rows[0].d
  await db.exec(readFileSync(join(ROOT, 'supabase/rollback/20261123120100_order_form.down.sql'), 'utf8'))
  const left = await db.query(`select table_name from information_schema.tables where table_schema='public' and table_name like 'form\_%'`)
  expect(left.rows).toEqual([])
  const cols = await db.query(`select column_name from information_schema.columns where table_schema='public' and column_name in ('user_id','screenshot_path','form_order_id') and table_name in ('buyers','payments','order_items')`)
  expect(cols.rows).toEqual([])
  const fn = await db.query(`select proname from pg_proc where proname in ('submit_order','get_order_form','my_orders','student_email','is_form_admin')`)
  expect(fn.rows).toEqual([])
  // payment_checked is back to the security-fixes version (no screenshot_path)
  const pc = (await db.query<{ d: string }>(`select pg_get_functiondef('public.payment_checked()'::regprocedure) d`)).rows[0].d
  expect(pc).not.toContain('screenshot_path')
  expect(pc).toContain('old.screenshot_url, old.import_id')
  // and the migration applies again
  await db.exec(readFileSync(join(mig, '20261123120100_order_form.sql'), 'utf8'))
  const pcAgain = (await db.query<{ d: string }>(`select pg_get_functiondef('public.payment_checked()'::regprocedure) d`)).rows[0].d
  expect(pcAgain).toBe(pcBefore)
  await db.close()
}, 60000)

it('security, storage and order-form migrations roll back in reverse order and re-apply', async () => {
  const src = readFileSync(join(ROOT, 'supabase/tests/db.test.ts'), 'utf8')
  const stub = /const SUPABASE_STUB = `([\s\S]*?)`/.exec(src)![1]
  const db = new PGlite()
  await db.exec(stub)
  const mig = join(ROOT, 'supabase/migrations')
  const rb = join(ROOT, 'supabase/rollback')
  for (const f of readdirSync(mig).filter((f) => f.endsWith('.sql')).sort()) await db.exec(readFileSync(join(mig, f), 'utf8'))
  const count = async () => ({
    buckets: (await db.query<{ n: number }>(`select count(*)::int n from storage.buckets`)).rows[0].n,
    policies: (await db.query<{ n: number }>(`select count(*)::int n from pg_policies where schemaname = 'storage'`)).rows[0].n,
  })
  expect(await count()).toEqual({ buckets: 2, policies: 6 })
  const def = async (f: string) => (await db.query<{ d: string }>(`select pg_get_functiondef('${f}'::regprocedure) d`)).rows[0].d
  const trig = async () => (await db.query<{ n: number }>(`select count(*)::int n from pg_trigger where tgname like 'form\_%\_audit'`)).rows[0].n
  expect(await def('public.submit_order(uuid,jsonb,jsonb,jsonb)')).toContain('submit_order:txn:')
  // 5 from the security review, plus form_discounts_audit (20261214120000) and
  // form_special_discounts_audit (20261217120000), not rolled back here
  expect(await trig()).toBe(7)
  // undo the security-review migration: back to exactly what 20261123120100 defined
  await db.exec(readFileSync(join(rb, '20261124120000_order_form_security.down.sql'), 'utf8'))
  expect(await def('public.submit_order(uuid,jsonb,jsonb,jsonb)')).not.toContain('submit_order:txn:')
  expect(await def('public.enforce_member_signup()')).not.toContain('raw_app_meta_data')
  expect(await trig()).toBe(2)
  expect(await count()).toEqual({ buckets: 2, policies: 6 })
  await db.exec(readFileSync(join(rb, '20261123120200_order_form_storage.down.sql'), 'utf8'))
  expect(await count()).toEqual({ buckets: 0, policies: 0 })
  // with storage gone, the order-form rollback also runs (its functions are no longer used by policies)
  await db.exec(readFileSync(join(rb, '20261123120100_order_form.down.sql'), 'utf8'))
  await db.exec(readFileSync(join(mig, '20261123120100_order_form.sql'), 'utf8'))
  await db.exec(readFileSync(join(mig, '20261123120200_order_form_storage.sql'), 'utf8'))
  await db.exec(readFileSync(join(mig, '20261124120000_order_form_security.sql'), 'utf8'))
  expect(await count()).toEqual({ buckets: 2, policies: 6 })
  expect(await trig()).toBe(7)
  await db.close()
}, 60000)

it('batch options (No batch, an alum batch) roll back to the previous submit_order and re-apply', async () => {
  const src = readFileSync(join(ROOT, 'supabase/tests/db.test.ts'), 'utf8')
  const stub = /const SUPABASE_STUB = `([\s\S]*?)`/.exec(src)![1]
  const db = new PGlite()
  await db.exec(stub)
  const mig = join(ROOT, 'supabase/migrations')
  const all = readdirSync(mig).filter((f) => f.endsWith('.sql')).sort()
  const def = async () => (await db.query<{ d: string }>(`select pg_get_functiondef('public.submit_order(uuid,jsonb,jsonb,jsonb)'::regprocedure) d`)).rows[0].d
  const helper = async () => (await db.query<{ n: number }>(`select count(*)::int n from pg_proc where proname = 'form_print_batch'`)).rows[0].n
  // the submit_order just before this migration
  for (const f of all.filter((f) => f < '20261210120000_form_batch_options.sql')) await db.exec(readFileSync(join(mig, f), 'utf8'))
  const before = await def()
  await db.exec(readFileSync(join(mig, '20261210120000_form_batch_options.sql'), 'utf8'))
  expect(await def()).toContain('form_print_batch')
  expect(await helper()).toBe(1)
  await db.exec(readFileSync(join(ROOT, 'supabase/rollback/20261210120000_form_batch_options.down.sql'), 'utf8'))
  expect(await def()).toBe(before)
  expect(await helper()).toBe(0)
  await db.exec(readFileSync(join(mig, '20261210120000_form_batch_options.sql'), 'utf8'))
  expect(await def()).toContain('form_print_batch')
  await db.close()
}, 60000)

it("the student's batch options roll back to the previous submit_order and re-apply", async () => {
  const src = readFileSync(join(ROOT, 'supabase/tests/db.test.ts'), 'utf8')
  const stub = /const SUPABASE_STUB = `([\s\S]*?)`/.exec(src)![1]
  const db = new PGlite()
  await db.exec(stub)
  const mig = join(ROOT, 'supabase/migrations')
  const all = readdirSync(mig).filter((f) => f.endsWith('.sql')).sort()
  const def = async () => (await db.query<{ d: string }>(`select pg_get_functiondef('public.submit_order(uuid,jsonb,jsonb,jsonb)'::regprocedure) d`)).rows[0].d
  for (const f of all.filter((f) => f < '20261213140000_form_student_batch.sql')) await db.exec(readFileSync(join(mig, f), 'utf8'))
  const before = await def()
  await db.exec(readFileSync(join(mig, '20261213140000_form_student_batch.sql'), 'utf8'))
  const after = await def()
  expect(after).toContain('form_print_batch(v_batch, v_round.student_batches)')
  await db.exec(readFileSync(join(ROOT, 'supabase/rollback/20261213140000_form_student_batch.down.sql'), 'utf8'))
  expect(await def()).toBe(before)
  await db.exec(readFileSync(join(mig, '20261213140000_form_student_batch.sql'), 'utf8'))
  expect(await def()).toBe(after)
  await db.close()
}, 60000)

it('the order deadline rolls back and re-applies', async () => {
  const src = readFileSync(join(ROOT, 'supabase/tests/db.test.ts'), 'utf8')
  const stub = /const SUPABASE_STUB = `([\s\S]*?)`/.exec(src)![1]
  const db = new PGlite()
  await db.exec(stub)
  const mig = join(ROOT, 'supabase/migrations')
  for (const f of readdirSync(mig).filter((x) => x.endsWith('.sql')).sort()) await db.exec(readFileSync(join(mig, f), 'utf8'))
  const has = async () => (await db.query<{ c: number; f: number }>(
    `select (select count(*)::int from information_schema.columns where table_name = 'form_rounds' and column_name = 'closes_at') c,
            (select count(*)::int from pg_proc where proname = 'form_deadline') f`)).rows[0]
  expect(await has()).toEqual({ c: 1, f: 1 })
  await db.exec(readFileSync(join(ROOT, 'supabase/rollback/20261213150000_form_deadline.down.sql'), 'utf8'))
  expect(await has()).toEqual({ c: 0, f: 0 })
  await db.exec(readFileSync(join(mig, '20261213150000_form_deadline.sql'), 'utf8'))
  expect(await has()).toEqual({ c: 1, f: 1 })
  await db.close()
}, 60000)

it('the sign-in page deadline grant rolls back and re-applies', async () => {
  const src = readFileSync(join(ROOT, 'supabase/tests/db.test.ts'), 'utf8')
  const stub = /const SUPABASE_STUB = `([\s\S]*?)`/.exec(src)![1]
  const db = new PGlite()
  await db.exec(stub)
  const mig = join(ROOT, 'supabase/migrations')
  for (const f of readdirSync(mig).filter((x) => x.endsWith('.sql')).sort()) await db.exec(readFileSync(join(mig, f), 'utf8'))
  const anon = async () => (await db.query<{ ok: boolean }>(`select has_function_privilege('anon', 'public.form_deadline()', 'execute') ok`)).rows[0].ok
  expect(await anon()).toBe(true)
  await db.exec(readFileSync(join(ROOT, 'supabase/rollback/20261213160000_form_deadline_public.down.sql'), 'utf8'))
  expect(await anon()).toBe(false)
  await db.exec(readFileSync(join(mig, '20261213160000_form_deadline_public.sql'), 'utf8'))
  expect(await anon()).toBe(true)
  await db.close()
}, 60000)

it('discounts for listed emails roll back to the previous prices and re-apply', async () => {
  const src = readFileSync(join(ROOT, 'supabase/tests/db.test.ts'), 'utf8')
  const stub = /const SUPABASE_STUB = `([\s\S]*?)`/.exec(src)![1]
  const db = new PGlite()
  await db.exec(stub)
  const mig = join(ROOT, 'supabase/migrations')
  const all = readdirSync(mig).filter((f) => f.endsWith('.sql')).sort()
  const def = async (f: string) => (await db.query<{ d: string }>(`select pg_get_functiondef('${f}'::regprocedure) d`)).rows[0].d
  const fns = ['public.get_order_form()', 'public.submit_order(uuid,jsonb,jsonb,jsonb)']
  const left = async () => (await db.query<{ t: number; c: number; f: number }>(
    `select (select count(*)::int from information_schema.tables where table_name = 'form_discounts') t,
            (select count(*)::int from information_schema.columns where (table_name, column_name) in (('order_items', 'price_inr'), ('form_rounds', 'discount_pct'))) c,
            (select count(*)::int from pg_proc where proname in ('form_price', 'form_discount_pct', 'form_admin_discounts', 'form_admin_set_discounts')) f`)).rows[0]
  for (const f of all.filter((f) => f < '20261214120000_form_discounts.sql')) await db.exec(readFileSync(join(mig, f), 'utf8'))
  const before = await Promise.all(fns.map(def))
  await db.exec(readFileSync(join(mig, '20261214120000_form_discounts.sql'), 'utf8'))
  const after = await Promise.all(fns.map(def))
  expect(after[0]).toContain('list_price_inr')
  expect(after[1]).toContain('form_price(v_product.price_inr, v_pct)')
  expect(await left()).toEqual({ t: 1, c: 2, f: 4 })
  await db.exec(readFileSync(join(ROOT, 'supabase/rollback/20261214120000_form_discounts.down.sql'), 'utf8'))
  expect(await Promise.all(fns.map(def))).toEqual(before)
  expect(await left()).toEqual({ t: 0, c: 0, f: 0 })
  await db.exec(readFileSync(join(mig, '20261214120000_form_discounts.sql'), 'utf8'))
  expect(await Promise.all(fns.map(def))).toEqual(after)
  await db.close()
}, 60000)

it('the item limit for listed emails rolls back to the previous functions and re-applies', async () => {
  const src = readFileSync(join(ROOT, 'supabase/tests/db.test.ts'), 'utf8')
  const stub = /const SUPABASE_STUB = `([\s\S]*?)`/.exec(src)![1]
  const db = new PGlite()
  await db.exec(stub)
  const mig = join(ROOT, 'supabase/migrations')
  const all = readdirSync(mig).filter((f) => f.endsWith('.sql')).sort()
  const FILE = '20261214130000_form_discount_max_items.sql'
  const fns = ['public.get_order_form()', 'public.submit_order(uuid,jsonb,jsonb,jsonb)', 'public.form_admin_discounts(uuid)', 'public.form_price(integer,integer)']
  const def = async (f: string) => (await db.query<{ d: string }>(`select pg_get_functiondef('${f}'::regprocedure) d`)).rows[0].d
  const setFn = async () => (await db.query<{ a: string }>(`select pg_get_function_identity_arguments(p.oid) a from pg_proc p where proname = 'form_admin_set_discounts'`)).rows.map((r) => r.a)
  const col = async () => (await db.query<{ n: number }>(`select count(*)::int n from information_schema.columns where table_name = 'form_rounds' and column_name = 'discount_max_items'`)).rows[0].n
  const granted = async (sig: string) => (await db.query<{ ok: boolean }>(`select has_function_privilege('authenticated', '${sig}', 'execute') ok`)).rows[0].ok
  for (const f of all.filter((f) => f < FILE)) await db.exec(readFileSync(join(mig, f), 'utf8'))
  const before = await Promise.all(fns.map(def))
  await db.exec(readFileSync(join(mig, FILE), 'utf8'))
  const after = await Promise.all(fns.map(def))
  expect(after[0]).toContain('discount_max_items')
  expect(await setFn()).toEqual(['p_campaign_id uuid, p_pct integer, p_emails text[], p_max_items integer'])
  expect(await granted('public.form_admin_set_discounts(uuid,integer,text[],integer)')).toBe(true)
  expect(await col()).toBe(1)
  await db.exec(readFileSync(join(ROOT, 'supabase/rollback/20261214130000_form_discount_max_items.down.sql'), 'utf8'))
  expect(await Promise.all(fns.map(def))).toEqual(before)
  expect(await setFn()).toEqual(['p_campaign_id uuid, p_pct integer, p_emails text[]'])
  expect(await granted('public.form_admin_set_discounts(uuid,integer,text[])')).toBe(true)
  expect(await col()).toBe(0)
  await db.exec(readFileSync(join(mig, FILE), 'utf8'))
  expect(await Promise.all(fns.map(def))).toEqual(after)
  await db.close()
}, 60000)

it('the discount on a few items rolls back to the previous functions and re-applies', async () => {
  const src = readFileSync(join(ROOT, 'supabase/tests/db.test.ts'), 'utf8')
  const stub = /const SUPABASE_STUB = `([\s\S]*?)`/.exec(src)![1]
  const db = new PGlite()
  await db.exec(stub)
  const mig = join(ROOT, 'supabase/migrations')
  const all = readdirSync(mig).filter((f) => f.endsWith('.sql')).sort()
  const FILE = '20261214140000_form_discount_items.sql'
  const fns = ['public.get_order_form()', 'public.submit_order(uuid,jsonb,jsonb,jsonb)', 'public.form_admin_set_discounts(uuid,integer,text[],integer)']
  const def = async (f: string) => (await db.query<{ d: string }>(`select pg_get_functiondef('${f}'::regprocedure) d`)).rows[0].d
  const note = async () => (await db.query<{ c: string | null }>(`select col_description('public.form_rounds'::regclass, a.attnum) c from pg_attribute a where a.attrelid = 'public.form_rounds'::regclass and a.attname = 'discount_max_items'`)).rows[0].c
  for (const f of all.filter((f) => f < FILE)) await db.exec(readFileSync(join(mig, f), 'utf8'))
  const before = await Promise.all(fns.map(def))
  await db.exec(readFileSync(join(mig, FILE), 'utf8'))
  const after = await Promise.all(fns.map(def))
  expect(after[0]).toContain('discount_items')
  expect(await note()).toMatch(/at most this many items/)
  await db.exec(readFileSync(join(ROOT, 'supabase/rollback/20261214140000_form_discount_items.down.sql'), 'utf8'))
  expect(await Promise.all(fns.map(def))).toEqual(before)
  expect(await note()).toBeNull()
  await db.exec(readFileSync(join(mig, FILE), 'utf8'))
  expect(await Promise.all(fns.map(def))).toEqual(after)
  await db.close()
}, 60000)

it('member prices roll back to the previous functions and re-apply', async () => {
  const src = readFileSync(join(ROOT, 'supabase/tests/db.test.ts'), 'utf8')
  const stub = /const SUPABASE_STUB = `([\s\S]*?)`/.exec(src)![1]
  const db = new PGlite()
  await db.exec(stub)
  const mig = join(ROOT, 'supabase/migrations')
  const all = readdirSync(mig).filter((f) => f.endsWith('.sql')).sort()
  const FILE = '20261214150000_form_member_prices.sql'
  const fns = ['public.get_order_form()', 'public.submit_order(uuid,jsonb,jsonb,jsonb)', 'public.form_admin_discounts(uuid)']
  const def = async (f: string) => (await db.query<{ d: string }>(`select pg_get_functiondef('${f}'::regprocedure) d`)).rows[0].d
  const setFn = async () => (await db.query<{ a: string }>(`select pg_get_function_identity_arguments(p.oid) a from pg_proc p where proname = 'form_admin_set_discounts'`)).rows.map((r) => r.a)
  const extra = async () => (await db.query<{ c: number; f: number }>(`select (select count(*)::int from information_schema.columns where table_name = 'form_rounds' and column_name = 'discount_prices') c,
     (select count(*)::int from pg_proc where proname = 'form_member_price') f`)).rows[0]
  const granted = async (sig: string) => (await db.query<{ ok: boolean }>(`select has_function_privilege('authenticated', '${sig}', 'execute') ok`)).rows[0].ok
  for (const f of all.filter((f) => f < FILE)) await db.exec(readFileSync(join(mig, f), 'utf8'))
  const before = await Promise.all(fns.map(def))
  const setBefore = await def('public.form_admin_set_discounts(uuid,integer,text[],integer)')
  await db.exec(readFileSync(join(mig, FILE), 'utf8'))
  const after = await Promise.all(fns.map(def))
  expect(after[0]).toContain('form_member_price')
  expect(await setFn()).toEqual(['p_campaign_id uuid, p_pct integer, p_emails text[], p_max_items integer, p_prices jsonb'])
  expect(await granted('public.form_admin_set_discounts(uuid,integer,text[],integer,jsonb)')).toBe(true)
  expect(await extra()).toEqual({ c: 1, f: 1 })
  await db.exec(readFileSync(join(ROOT, 'supabase/rollback/20261214150000_form_member_prices.down.sql'), 'utf8'))
  expect(await Promise.all(fns.map(def))).toEqual(before)
  expect(await def('public.form_admin_set_discounts(uuid,integer,text[],integer)')).toEqual(setBefore)
  expect(await granted('public.form_admin_set_discounts(uuid,integer,text[],integer)')).toBe(true)
  expect(await extra()).toEqual({ c: 0, f: 0 })
  await db.exec(readFileSync(join(mig, FILE), 'utf8'))
  expect(await Promise.all(fns.map(def))).toEqual(after)
  await db.close()
}, 60000)

it('the @mandevian.com sign-in rolls back to the previous functions and re-applies', async () => {
  const src = readFileSync(join(ROOT, 'supabase/tests/db.test.ts'), 'utf8')
  const stub = /const SUPABASE_STUB = `([\s\S]*?)`/.exec(src)![1]
  const db = new PGlite()
  await db.exec(stub)
  const mig = join(ROOT, 'supabase/migrations')
  const all = readdirSync(mig).filter((f) => f.endsWith('.sql')).sort()
  const FILE = '20261215140000_form_student_domains.sql'
  const fns = ['public.enforce_member_signup()', 'public.student_email()']
  const def = async (f: string) => (await db.query<{ d: string }>(`select pg_get_functiondef('${f}'::regprocedure) d`)).rows[0].d
  const has = async () => (await db.query<{ n: number }>(`select count(*)::int n from pg_proc where proname = 'is_student_email'`)).rows[0].n
  for (const f of all.filter((f) => f < FILE)) await db.exec(readFileSync(join(mig, f), 'utf8'))
  const before = await Promise.all(fns.map(def))
  await db.exec(readFileSync(join(mig, FILE), 'utf8'))
  const after = await Promise.all(fns.map(def))
  expect(after[1]).toContain('is_student_email')
  expect(await has()).toBe(1)
  await db.exec(readFileSync(join(ROOT, 'supabase/rollback/20261215140000_form_student_domains.down.sql'), 'utf8'))
  expect(await Promise.all(fns.map(def))).toEqual(before)
  expect(await has()).toBe(0)
  await db.exec(readFileSync(join(mig, FILE), 'utf8'))
  expect(await Promise.all(fns.map(def))).toEqual(after)
  await db.close()
}, 60000)

it('the checkout address rolls back to the previous functions and re-applies', async () => {
  const src = readFileSync(join(ROOT, 'supabase/tests/db.test.ts'), 'utf8')
  const stub = /const SUPABASE_STUB = `([\s\S]*?)`/.exec(src)![1]
  const db = new PGlite()
  await db.exec(stub)
  const mig = join(ROOT, 'supabase/migrations')
  const all = readdirSync(mig).filter((f) => f.endsWith('.sql')).sort()
  const FILE = '20261216120000_form_address.sql'
  const fns = ['public.get_order_form()', 'public.submit_order(uuid,jsonb,jsonb,jsonb)']
  const def = async (f: string) => (await db.query<{ d: string }>(`select pg_get_functiondef('${f}'::regprocedure) d`)).rows[0].d
  const col = async () => (await db.query<{ n: number }>(`select count(*)::int n from information_schema.columns where table_name = 'buyers' and column_name = 'address'`)).rows[0].n
  for (const f of all.filter((f) => f < FILE)) await db.exec(readFileSync(join(mig, f), 'utf8'))
  const before = await Promise.all(fns.map(def))
  await db.exec(readFileSync(join(mig, FILE), 'utf8'))
  const after = await Promise.all(fns.map(def))
  expect(after[1]).toContain('v_address')
  expect(await col()).toBe(1)
  await db.exec(readFileSync(join(ROOT, 'supabase/rollback/20261216120000_form_address.down.sql'), 'utf8'))
  expect(await Promise.all(fns.map(def))).toEqual(before)
  expect(await col()).toBe(0)
  await db.exec(readFileSync(join(mig, FILE), 'utf8'))
  expect(await Promise.all(fns.map(def))).toEqual(after)
  await db.close()
}, 60000)

it('special per-person discounts roll back to the previous functions and re-apply', async () => {
  const src = readFileSync(join(ROOT, 'supabase/tests/db.test.ts'), 'utf8')
  const stub = /const SUPABASE_STUB = `([\s\S]*?)`/.exec(src)![1]
  const db = new PGlite()
  await db.exec(stub)
  const mig = join(ROOT, 'supabase/migrations')
  const all = readdirSync(mig).filter((f) => f.endsWith('.sql')).sort()
  const FILE = '20261217120000_form_special_discounts.sql'
  const fns = ['public.get_order_form()', 'public.submit_order(uuid,jsonb,jsonb,jsonb)', 'public.form_discount_used(uuid)']
  const def = async (f: string) => (await db.query<{ d: string }>(`select pg_get_functiondef('${f}'::regprocedure) d`)).rows[0].d
  const left = async () => (await db.query<{ n: number }>(
    `select (select count(*) from information_schema.tables where table_name = 'form_special_discounts')
          + (select count(*) from information_schema.columns where table_name = 'order_items' and column_name = 'special_off_inr')
          + (select count(*) from pg_proc where proname in ('form_item_price', 'form_special_used', 'form_admin_special_discounts', 'form_admin_set_special_discount')) as n`)).rows[0].n
  for (const f of all.filter((f) => f < FILE)) await db.exec(readFileSync(join(mig, f), 'utf8'))
  const before = await Promise.all(fns.map(def))
  await db.exec(readFileSync(join(mig, FILE), 'utf8'))
  const after = await Promise.all(fns.map(def))
  expect(after[1]).toContain('form_special_discounts')
  expect(Number(await left())).toBe(6)
  await db.exec(readFileSync(join(ROOT, 'supabase/rollback/20261217120000_form_special_discounts.down.sql'), 'utf8'))
  expect(await Promise.all(fns.map(def))).toEqual(before)
  expect(Number(await left())).toBe(0)
  await db.exec(readFileSync(join(mig, FILE), 'utf8'))
  expect(await Promise.all(fns.map(def))).toEqual(after)
  await db.close()
}, 60000)
