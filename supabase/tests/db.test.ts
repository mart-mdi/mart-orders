/**
 * Runs the real migrations in an in-memory Postgres (PGlite) with a minimal stand-in for
 * Supabase's auth schema, then checks permissions and the audit trail as different users.
 * This is what "enforced in the database" means: these calls go straight to SQL, no UI.
 */
import { PGlite } from '@electric-sql/pglite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const MIGRATIONS = join(__dirname, '..', 'migrations')

// Just enough of Supabase for the migrations: roles, auth.users, auth.uid(), auth.jwt().
const SUPABASE_STUB = `
  create role anon nologin;
  create role authenticated nologin;
  create schema auth;
  grant usage on schema auth to anon, authenticated;
  grant usage on schema public to anon, authenticated;
  create table auth.users (id uuid primary key default gen_random_uuid(), email text, raw_user_meta_data jsonb,
                           raw_app_meta_data jsonb default '{"provider": "google", "providers": ["google"]}');
  create table auth.identities (id uuid primary key default gen_random_uuid(), user_id uuid, provider text, identity_data jsonb);
  create function auth.jwt() returns jsonb language sql stable as $$
    select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
  $$;
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(auth.jwt() ->> 'sub', '')::uuid
  $$;
  grant execute on all functions in schema auth to anon, authenticated;

  -- Supabase Storage, just the parts the policies use
  create schema storage;
  grant usage on schema storage to anon, authenticated;
  create table storage.buckets (id text primary key, name text, public boolean default false,
                                file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets,
                                name text not null, owner uuid default auth.uid(), created_at timestamptz default now(), metadata jsonb,
                                unique (bucket_id, name));
  create function storage.foldername(name text) returns text[] language sql immutable as $$
    select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1]
  $$;
  alter table storage.objects enable row level security;
  grant select, insert, update, delete on storage.objects to authenticated;
  grant select on storage.buckets to authenticated;
  grant execute on all functions in schema storage to anon, authenticated;
`

const USERS = {
  main: { sub: '00000000-0000-0000-0000-000000000001', email: 'main@mdi.ac.in', role: 'main_admin' },
  admin: { sub: '00000000-0000-0000-0000-000000000002', email: 'admin@mdi.ac.in', role: 'admin' },
  ops: { sub: '00000000-0000-0000-0000-000000000003', email: 'ops@mdi.ac.in', role: 'ops' },
  stranger: { sub: '00000000-0000-0000-0000-000000000009', email: 'someone@mdi.ac.in', role: null },
  // order form: students and a form admin are not MART members
  student: { sub: '00000000-0000-0000-0000-000000000010', email: 'student@mdi.ac.in', role: null },
  student2: { sub: '00000000-0000-0000-0000-000000000011', email: 'student2@mdi.ac.in', role: null },
  formadmin: { sub: '00000000-0000-0000-0000-000000000012', email: 'formadmin@mdi.ac.in', role: null },
} as const
type Who = keyof typeof USERS

let db: PGlite

/** Run SQL as a signed-in user (role authenticated + JWT claims), like PostgREST does. */
async function as<T = Record<string, unknown>>(who: Who, sql: string, params: unknown[] = []) {
  const u = USERS[who]
  return asClaims<T>(
    { sub: u.sub, email: u.email, role: 'authenticated', app_metadata: { provider: 'google', providers: ['google'] } },
    sql,
    params,
  )
}

/** Run SQL with exactly these JWT claims. */
async function asClaims<T = Record<string, unknown>>(claims: object, sql: string, params: unknown[] = []) {
  return db.transaction(async (tx) => {
    await tx.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)])
    await tx.exec('set local role authenticated')
    const res = await tx.query<T>(sql, params)
    return res
  })
}

async function fails(p: Promise<unknown>): Promise<string> {
  try {
    await p
  } catch (e) {
    return (e as Error).message
  }
  throw new Error('expected the query to fail, but it succeeded')
}

let itemId: string
let productId: string
let campaignId: string
let emptyAfterMigrations = false

beforeAll(async () => {
  db = new PGlite()
  await db.exec(SUPABASE_STUB)
  for (const f of readdirSync(MIGRATIONS).filter((x) => x.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(join(MIGRATIONS, f), 'utf8'))
  }
  // the migrations seed exactly one first main admin (MART's); these tests use their own users
  const seeded = await db.query<{ email: string; role: string }>(`select email, role from public.members`)
  expect(seeded.rows).toHaveLength(1)
  expect(seeded.rows[0].role).toBe('main_admin')
  expect(seeded.rows[0].email).toMatch(/@mdi\.ac\.in$/)
  const firstAdmin = seeded.rows[0].email
  // MART's database starts with no sales rounds or products
  emptyAfterMigrations = (await db.query<{ n: number }>(`select count(*)::int as n from public.products`)).rows[0].n === 0 &&
    (await db.query<{ n: number }>(`select count(*)::int as n from public.campaigns`)).rows[0].n === 0
  // test fixture: the old 2026 polo round (was a seed migration)
  await db.exec(`
    insert into public.campaigns (name) values ('Batch Tees 2026');
    insert into public.products (campaign_id, name, colour, price_inr, sizes, form_keywords, sort_order)
    select c.id, p.name, p.colour, p.price, p.sizes, p.keywords, p.sort_order
      from public.campaigns c
     cross join (values
       ('Classic MDI Navy Blue', 'Navy Blue', 699, array['XXS','XS','S','M','L','XL','XXL','XXXL'], array['navy','blue'], 1),
       ('Classic MDI Baby Pink', 'Baby Pink', 699, array['XXS','XS','S','M','L','XL','XXL','XXXL'], array['pink'], 2),
       ('Premium UCB Black', 'Black', 1049, array['XS','S','M','L','XL','XXL','XXXL'], array['black'], 3),
       ('Premium UCB White', 'White', 1049, array['XS','S','M','L','XL','XXL','XXXL'], array['white'], 4)
     ) as p(name, colour, price, sizes, keywords, sort_order)
     where c.name = 'Batch Tees 2026';
  `)
  // seed members as the SQL editor would (superuser, no JWT)
  for (const u of Object.values(USERS)) {
    if (u.role) {
      await db.query(`insert into public.members (email, display_name, role) values ($1, $2, $3)`, [
        u.email,
        u.email.split('@')[0],
        u.role,
      ])
    }
  }
  await db.query(`delete from public.members where email = $1`, [firstAdmin])
  const p = await db.query<{ id: string; campaign_id: string }>(
    `select id, campaign_id from public.products where name = 'Classic MDI Navy Blue'`,
  )
  productId = p.rows[0].id
  campaignId = p.rows[0].campaign_id

  const res = await as<{ import_orders: { items_created: number } }>(
    'admin',
    `select public.import_orders($1, 'fake.csv', 2, 0, $2::jsonb, $3::jsonb)`,
    [
      campaignId,
      JSON.stringify([
        { roll_no: 'pgp26-001', name: 'Test One', email: 'one@example.test' },
        { roll_no: 'PGP26-002', name: 'Test Two', email: 'two@example.test' },
      ]),
      JSON.stringify([
        { roll_no: 'PGP26-001', product_id: productId, size: 'M', print_name: 'ONE', source_slot: 1 },
        { roll_no: 'PGP26-001', product_id: productId, size: 'L', print_name: null, source_slot: 2 },
        { roll_no: 'PGP26-002', product_id: productId, size: 'S', print_name: 'TWO', source_slot: 1 },
      ]),
    ],
  )
  expect(res.rows[0].import_orders.items_created).toBe(3)
  const item = await db.query<{ id: string }>(`select id from public.order_items where size = 'M'`)
  itemId = item.rows[0].id
}, 60_000)

afterAll(async () => {
  await db?.close()
})

describe('migrations', () => {
  it('start with no sales rounds or products (MART adds them in the app)', () => {
    expect(emptyAfterMigrations).toBe(true)
  })
})

describe('sign-in gate', () => {
  it('refuses to create an auth user who is not @mdi.ac.in and not on the team list', async () => {
    const msg = await fails(db.query(`insert into auth.users (email) values ('random@gmail.com')`))
    expect(msg).toMatch(/Only @mdi.ac.in or @mandevian.com Google accounts/) // a Google sign-up (the stub's default)
  })
  it('lets a form guest (non-MDI, added in the SQL editor) sign up and order as a student, nothing more', async () => {
    const guest = { sub: '00000000-0000-0000-0000-000000000020', email: 'Tester@Gmail.com', role: 'authenticated', app_metadata: { provider: 'google', providers: ['google'] } }
    expect(await fails(db.query(`insert into auth.users (email) values ('tester@gmail.com')`))).toMatch(/Only @mdi.ac.in/)
    await db.query(`insert into public.form_guests (email, note) values ('tester@gmail.com', 'payment testing')`)
    await db.query(`insert into auth.users (id, email) values ($1, $2)`, [guest.sub, guest.email])
    const r = await asClaims<{ e: string | null; member: boolean }>(guest, `select public.student_email() as e, public.my_role() is not null as member`)
    expect(r.rows[0]).toEqual({ e: 'tester@gmail.com', member: false })
    // the list itself is SQL-editor only
    expect(await fails(asClaims(guest, `select * from public.form_guests`))).toMatch(/permission denied/)
    expect(await fails(asClaims(guest, `insert into public.form_guests (email) values ('x@gmail.com')`))).toMatch(/permission denied/)
  })
  it('lets a @mandevian.com (MDI alumni) account sign up and order as a student, with no MART Orders access', async () => {
    const alum = { sub: '00000000-0000-0000-0000-000000000021', email: 'Some.Alum@Mandevian.com', role: 'authenticated', app_metadata: { provider: 'google', providers: ['google'] } }
    await db.query(`insert into auth.users (id, email) values ($1, $2)`, [alum.sub, alum.email])
    const r = await asClaims<{ e: string | null; member: boolean; mdi: boolean }>(alum,
      `select public.student_email() as e, public.my_role() is not null as member, public.is_mdi_email(public.signed_in_email()) as mdi`)
    expect(r.rows[0]).toEqual({ e: 'some.alum@mandevian.com', member: false, mdi: false })
    // only those two domains: look-alikes are refused
    for (const e of ['x@notmandevian.com', 'x@mandevian.com.evil.org', 'x@mdi.ac.in.evil.org']) {
      expect(await fails(db.query(`insert into auth.users (email) values ($1)`, [e])), e).toMatch(/Only @mdi.ac.in or @mandevian.com/)
    }
  })
  it('lets any @mdi.ac.in account sign up (students, for the order form) without making them members', async () => {
    await db.query(`insert into auth.users (email) values ('Fresh.Student@mdi.ac.in')`)
    const r = await db.query<{ n: number }>(`select count(*)::int as n from public.members where email = 'fresh.student@mdi.ac.in'`)
    expect(r.rows[0].n).toBe(0)
  })
  it('lets a team member sign up and links their member row', async () => {
    await db.query(`insert into auth.users (email) values ('OPS@mdi.ac.in')`)
    const r = await db.query<{ ok: boolean }>(
      `select m.user_id = u.id as ok from public.members m join auth.users u on lower(u.email) = m.email
        where m.email = 'ops@mdi.ac.in'`,
    )
    expect(r.rows[0].ok).toBe(true)
  })
  it('link_my_member sets user_id from the JWT', async () => {
    await as('admin', `select public.link_my_member()`)
    const r = await db.query<{ user_id: string }>(`select user_id from public.members where email = 'admin@mdi.ac.in'`)
    expect(r.rows[0].user_id).toBe(USERS.admin.sub)
  })
  it('only accepts @mdi.ac.in emails on the team list (except backup super admins)', async () => {
    const msg = await fails(as('main', `insert into public.members (email, display_name) values ('x@gmail.com', 'X')`))
    expect(msg).toMatch(/need an @mdi.ac.in email/)
    const bad = await fails(as('main', `insert into public.members (email, display_name, role) values ('not an email', 'X', 'main_admin')`))
    expect(bad).toMatch(/check constraint/)
  })
})

describe('who can see data', () => {
  it('a signed-in non-member sees nothing', async () => {
    const r = await as('stranger', `select * from public.order_items`)
    expect(r.rows).toHaveLength(0)
    const b = await as('stranger', `select * from public.buyers`)
    expect(b.rows).toHaveLength(0)
  })
  it('anon has no access at all', async () => {
    const msg = await fails(
      db.transaction(async (tx) => {
        await tx.exec('set local role anon')
        await tx.query('select * from public.order_items')
      }),
    )
    expect(msg).toMatch(/permission denied/)
  })
  it('anon can call ping (keep-alive) and nothing else', async () => {
    const r = await db.transaction(async (tx) => {
      await tx.exec('set local role anon')
      return tx.query<{ ping: string }>('select public.ping()')
    })
    expect(r.rows[0].ping).toBe('ok')
    const msg = await fails(
      db.transaction(async (tx) => {
        await tx.exec('set local role anon')
        await tx.query(`select public.set_items_status('{}', 'received')`)
      }),
    )
    expect(msg).toMatch(/permission denied/)
  })
  it('every member can read items', async () => {
    for (const w of ['main', 'admin', 'ops'] as const) {
      const r = await as(w, `select id from public.order_items`)
      expect(r.rows).toHaveLength(3)
    }
  })
})

describe('Ops limits', () => {
  it('Ops cannot delete', async () => {
    await as('ops', `delete from public.order_items`)
    await as('ops', `delete from public.buyers`)
    const r = await db.query<{ n: number }>(`select count(*)::int as n from public.order_items`)
    expect(r.rows[0].n).toBe(3) // RLS: delete matched no rows
  })
  it('Ops cannot change roles or add members', async () => {
    await as('ops', `update public.members set role = 'main_admin' where email = 'ops@mdi.ac.in'`)
    const r = await db.query<{ role: string }>(`select role from public.members where email = 'ops@mdi.ac.in'`)
    expect(r.rows[0].role).toBe('ops')
    const msg = await fails(
      as('ops', `insert into public.members (email, display_name, role) values ('new@mdi.ac.in', 'N', 'admin')`),
    )
    expect(msg).toMatch(/row-level security/)
  })
  it('Ops can change status but not other columns', async () => {
    const n = await as<{ set_items_status: number }>('ops', `select public.set_items_status($1, 'received')`, [
      [itemId],
    ])
    expect(n.rows[0].set_items_status).toBe(1)
    const msg = await fails(as('ops', `update public.order_items set size = 'XL' where id = $1`, [itemId]))
    expect(msg).toMatch(/status only/)
  })
  it('Ops cannot write the audit log', async () => {
    const msg = await fails(as('ops', `insert into public.audit_log (action, table_name) values ('INSERT', 'x')`))
    expect(msg).toMatch(/permission denied/)
  })
})

describe('names come from Google', () => {
  it('first sign-in takes the Google name, not what was typed', async () => {
    await db.query(`insert into public.members (email, display_name, role) values ('name.test@mdi.ac.in', 'Typed Name', 'ops')`)
    await db.query(`insert into auth.users (email, raw_user_meta_data) values ('name.test@mdi.ac.in', '{"full_name":"Real Google Name"}')`)
    const r = await db.query<{ display_name: string }>(`select display_name from public.members where email = 'name.test@mdi.ac.in'`)
    expect(r.rows[0].display_name).toBe('Real Google Name')
  })
  it('each sign-in refreshes the name from the Google identity', async () => {
    await db.query(`insert into auth.identities (user_id, provider, identity_data) values ($1, 'google', '{"full_name":"Ops From Google"}')`, [USERS.ops.sub])
    await db.transaction(async (tx) => {
      await tx.query(`select set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({
          sub: USERS.ops.sub,
          email: USERS.ops.email,
          role: 'authenticated',
          app_metadata: { provider: 'google' },
        }),
      ])
      await tx.exec('set local role authenticated')
      await tx.query('select public.link_my_member()')
    })
    const r = await db.query<{ display_name: string }>(`select display_name from public.members where email = 'ops@mdi.ac.in'`)
    expect(r.rows[0].display_name).toBe('Ops From Google')
    // put the short name back for the audit-log tests below
    await db.query(`update public.members set display_name = 'ops' where email = 'ops@mdi.ac.in'`)
    await db.query(`delete from auth.identities where user_id = $1`, [USERS.ops.sub])
  })
  it('the activity log uses the nickname when one is set', async () => {
    await as('main', `update public.members set nickname = 'Opsy' where email = 'ops@mdi.ac.in'`)
    await as('ops', `insert into public.notes (buyer_id, body, created_by) select id, 'nickname check', $1 from public.buyers limit 1`, [
      USERS.ops.sub,
    ])
    const r = await db.query<{ actor_name: string }>(
      `select actor_name from public.audit_log where table_name = 'notes' order by id desc limit 1`,
    )
    expect(r.rows[0].actor_name).toBe('Opsy')
    await db.query(`update public.members set nickname = null where email = 'ops@mdi.ac.in'`)
  })
})

describe('deleting products', () => {
  it('an admin can delete a product nobody ordered', async () => {
    await as('admin', `insert into public.products (campaign_id, name, colour, price_inr) values ($1, 'Temp Hoodie', 'Grey', 999)`, [
      campaignId,
    ])
    await as('admin', `delete from public.products where name = 'Temp Hoodie'`)
    expect((await db.query(`select 1 from public.products where name = 'Temp Hoodie'`)).rows).toHaveLength(0)
  })
  it('a product with orders cannot be deleted, even by an admin', async () => {
    const msg = await fails(as('admin', `delete from public.products where id = $1`, [productId]))
    expect(msg).toMatch(/foreign key/)
  })
  it('Ops cannot delete products', async () => {
    await as('admin', `insert into public.products (campaign_id, name, colour, price_inr) values ($1, 'Temp Cap', 'Black', 299)`, [
      campaignId,
    ])
    await as('ops', `delete from public.products where name = 'Temp Cap'`)
    expect((await db.query(`select 1 from public.products where name = 'Temp Cap'`)).rows).toHaveLength(1)
  })
})

describe('roles', () => {
  it('there is no separate IT role any more (merged into admin)', async () => {
    const r = await db.query<{ v: string }>(`select key as v from public.roles order by sort_order`)
    expect(r.rows.map((x) => x.v)).toEqual(['main_admin', 'admin', 'ops'])
  })
  it('the super admin can add, change and remove admins and ops', async () => {
    await as('main', `insert into public.members (email, display_name, role) values ('temp.admin@mdi.ac.in', 'T', 'admin')`)
    await as('main', `update public.members set role = 'ops' where email = 'temp.admin@mdi.ac.in'`)
    await as('main', `delete from public.members where email = 'temp.admin@mdi.ac.in'`)
    expect((await db.query(`select 1 from public.members where email = 'temp.admin@mdi.ac.in'`)).rows).toHaveLength(0)
  })
  it('Ops cannot add team members', async () => {
    const msg = await fails(
      as('ops', `insert into public.members (email, display_name, role) values ('x.ops@mdi.ac.in', 'X', 'ops')`),
    )
    expect(msg).toMatch(/row-level security/)
  })
})

describe('Team & roles', () => {
  it('an admin can add members and change roles', async () => {
    await as('admin', `insert into public.members (email, display_name, role) values ('newops@mdi.ac.in', 'New Ops', 'ops')`)
    await as('admin', `update public.members set role = 'admin' where email = 'newops@mdi.ac.in'`)
    const r = await db.query<{ role: string }>(`select role from public.members where email = 'newops@mdi.ac.in'`)
    expect(r.rows[0].role).toBe('admin')
  })
  it('an admin cannot create a main admin or edit one', async () => {
    const msg = await fails(
      as('admin', `insert into public.members (email, display_name, role) values ('boss@mdi.ac.in', 'B', 'main_admin')`),
    )
    expect(msg).toMatch(/row-level security/)
    const promote = await fails(as('admin', `update public.members set role = 'main_admin' where email = 'newops@mdi.ac.in'`))
    expect(promote).toMatch(/row-level security/)
    await as('admin', `update public.members set active = false where email = 'main@mdi.ac.in'`)
    const r = await db.query<{ active: boolean }>(`select active from public.members where email = 'main@mdi.ac.in'`)
    expect(r.rows[0].active).toBe(true)
  })
  it('an admin cannot delete members; the main admin can', async () => {
    await as('admin', `delete from public.members where email = 'newops@mdi.ac.in'`)
    expect((await db.query(`select 1 from public.members where email = 'newops@mdi.ac.in'`)).rows).toHaveLength(1)
    await as('main', `delete from public.members where email = 'newops@mdi.ac.in'`)
    expect((await db.query(`select 1 from public.members where email = 'newops@mdi.ac.in'`)).rows).toHaveLength(0)
  })
})

describe('handovers', () => {
  it('cannot mark handed over without the handover desk', async () => {
    const msg = await fails(as('admin', `update public.order_items set status = 'handed_over' where id = $1`, [itemId]))
    expect(msg).toMatch(/handover desk/)
  })
  it('cannot hand over a shirt that is not in MART yet', async () => {
    const other = await db.query<{ id: string }>(`select id from public.order_items where size = 'S'`)
    const msg = await fails(as('ops', `select public.record_handover($1, 'self')`, [[other.rows[0].id]]))
    expect(msg).toMatch(/received/)
  })
  it('needs collector name and roll no. when someone else collects', async () => {
    const msg = await fails(as('ops', `select public.record_handover($1, 'collected_by_other', '', '')`, [[itemId]]))
    expect(msg).toMatch(/handover_collector_required/)
  })
  it('Ops records a handover to someone else', async () => {
    await as('ops', `select public.record_handover($1, 'collected_by_other', 'Friend Name', 'pgp26-050')`, [[itemId]])
    const r = await db.query<{ status: string; collector_roll: string; handed_by: string }>(
      `select i.status, h.collector_roll, h.handed_by from public.order_items i
         join public.handovers h on h.item_id = i.id where i.id = $1`,
      [itemId],
    )
    expect(r.rows[0]).toMatchObject({ status: 'handed_over', collector_roll: 'PGP26-050', handed_by: USERS.ops.sub })
  })
  it('the same shirt cannot be handed over twice', async () => {
    const msg = await fails(as('ops', `select public.record_handover($1, 'self')`, [[itemId]]))
    expect(msg).toMatch(/received/)
  })
  it('Ops cannot undo a handover; admins can, with a reason', async () => {
    const msg = await fails(as('ops', `select public.undo_handover($1, 'mistake')`, [itemId]))
    expect(msg).toMatch(/cannot undo/)
    const noReason = await fails(as('admin', `select public.undo_handover($1, '  ')`, [itemId]))
    expect(noReason).toMatch(/reason/)
    await as('admin', `select public.undo_handover($1, 'Wrong student')`, [itemId])
    const r = await db.query<{ status: string }>(`select status from public.order_items where id = $1`, [itemId])
    expect(r.rows[0].status).toBe('received')
  })
})

describe('audit log', () => {
  it('records every status change and handover with the user', async () => {
    const r = await db.query<{ action: string; table_name: string; actor_name: string; changed: string[] | null }>(
      `select action, table_name, actor_name, changed from public.audit_log where item_id = $1 order by id`,
      [itemId],
    )
    const lines = r.rows.map((x) => `${x.table_name}:${x.action}:${x.actor_name}:${(x.changed ?? []).join(',')}`)
    expect(lines).toEqual([
      'order_items:INSERT:admin:',
      'order_items:UPDATE:ops:status',
      'handovers:INSERT:ops:',
      'order_items:UPDATE:ops:status',
      'handovers:UPDATE:admin:undo_reason,undone_at,undone_by',
      'order_items:UPDATE:admin:status',
    ])
  })
  it('stores old and new values', async () => {
    const r = await db.query<{ old_data: { status: string }; new_data: { status: string } }>(
      `select old_data, new_data from public.audit_log
        where item_id = $1 and table_name = 'order_items' and action = 'UPDATE' order by id limit 1`,
      [itemId],
    )
    expect(r.rows[0].old_data.status).toBe('ordered')
    expect(r.rows[0].new_data.status).toBe('received')
  })
  it('is append-only even for the database owner', async () => {
    expect(await fails(db.query(`delete from public.audit_log`))).toMatch(/append-only/)
    expect(await fails(db.query(`update public.audit_log set actor_name = 'x'`))).toMatch(/append-only/)
  })
  it('members can read it', async () => {
    const r = await as('ops', `select count(*)::int as n from public.audit_log`)
    expect((r.rows[0] as { n: number }).n).toBeGreaterThan(5)
  })
})

describe('main admin safety', () => {
  it('the last main admin cannot be demoted', async () => {
    const msg = await fails(as('main', `update public.members set role = 'admin' where email = 'main@mdi.ac.in'`))
    expect(msg).toMatch(/at least one active super admin/)
  })
})



describe('backup super admins (non-MDI)', () => {
  const BACKUP = 'mart.backup@gmail.com'
  it('a super admin can add a personal email, but only as super admin', async () => {
    await as('main', `insert into public.members (email, display_name, role) values ($1, 'Backup', 'main_admin')`, [BACKUP])
    const asOps = await fails(as('main', `insert into public.members (email, display_name, role) values ('y@gmail.com', 'Y', 'ops')`))
    expect(asOps).toMatch(/need an @mdi.ac.in email/)
    const demote = await fails(as('main', `update public.members set role = 'admin' where email = $1`, [BACKUP]))
    expect(demote).toMatch(/can only be a super admin/)
  })
  it('an admin cannot add one', async () => {
    const msg = await fails(as('admin', `insert into public.members (email, display_name, role) values ('z@gmail.com', 'Z', 'main_admin')`))
    expect(msg).toMatch(/row-level security/)
  })
  it('is invisible to admins and ops, visible to super admins', async () => {
    for (const who of ['admin', 'ops'] as const) {
      const r = await as(who, `select 1 from public.members where email = $1`, [BACKUP])
      expect(r.rows).toHaveLength(0)
      const log = await as(who, `select 1 from public.audit_log where table_name = 'members' and new_data ->> 'email' = $1`, [BACKUP])
      expect(log.rows).toHaveLength(0)
    }
    expect((await as('main', `select 1 from public.members where email = $1`, [BACKUP])).rows).toHaveLength(1)
    expect((await as('main', `select 1 from public.audit_log where new_data ->> 'email' = $1`, [BACKUP])).rows.length).toBeGreaterThan(0)
  })
  it('can sign in and acts as a super admin', async () => {
    await db.query(`insert into auth.users (email) values ($1)`, [BACKUP])
    const r = await db.transaction(async (tx) => {
      await tx.query(`select set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({ sub: '00000000-0000-0000-0000-0000000000bb', email: BACKUP, role: 'authenticated', app_metadata: { provider: 'google' } }),
      ])
      await tx.exec('set local role authenticated')
      return tx.query<{ ok: boolean }>(`select public.is_super() as ok`)
    })
    expect(r.rows[0].ok).toBe(true)
  })
  it('a super admin can remove it', async () => {
    await as('main', `delete from public.members where email = $1`, [BACKUP])
    expect((await db.query(`select 1 from public.members where email = $1`, [BACKUP])).rows).toHaveLength(0)
  })
})

describe('roles & permissions (configurable)', () => {
  it('a new role gets exactly the ticked permissions', async () => {
    await as('main', `insert into public.roles (key, name) values ('volunteer', 'Volunteer')`)
    await as('main', `insert into public.role_permissions (role_key, permission) values ('volunteer', 'hand_over')`)
    await as('main', `insert into public.members (email, display_name, role) values ('vol@mdi.ac.in', 'Vol', 'volunteer')`)
    const can = async (p: string) =>
      (
        await db.transaction(async (tx) => {
          await tx.query(`select set_config('request.jwt.claims', $1, true)`, [
            JSON.stringify({ sub: '00000000-0000-0000-0000-0000000000aa', email: 'vol@mdi.ac.in', role: 'authenticated', app_metadata: { provider: 'google' } }),
          ])
          await tx.exec('set local role authenticated')
          return tx.query<{ ok: boolean }>(`select public.has_perm($1) as ok`, [p])
        })
      ).rows[0].ok
    expect(await can('hand_over')).toBe(true)
    expect(await can('receive_stock')).toBe(false)
    expect(await can('delete_items')).toBe(false)
  })
  it('unticking a permission takes effect in the database', async () => {
    await as('main', `delete from public.role_permissions where role_key = 'ops' and permission = 'spare_stock'`)
    const msg = await fails(as('ops', `insert into public.spare_stock (product_id, size, quantity) values ($1, 'M', 2)`, [productId]))
    expect(msg).toMatch(/row-level security/)
    await as('main', `insert into public.role_permissions (role_key, permission) values ('ops', 'spare_stock')`)
    await as('ops', `insert into public.spare_stock (product_id, size, quantity) values ($1, 'M', 2)`, [productId])
  })
  it('only the super admin can change permissions or roles', async () => {
    const msg = await fails(as('admin', `insert into public.role_permissions (role_key, permission) values ('admin', 'remove_members')`))
    expect(msg).toMatch(/row-level security/)
    const msg2 = await fails(as('admin', `insert into public.roles (key, name) values ('boss', 'Boss')`))
    expect(msg2).toMatch(/row-level security/)
  })
  it('the super admin role cannot be deleted or edited', async () => {
    expect(await fails(as('main', `delete from public.roles where key = 'main_admin'`))).toMatch(/cannot be deleted/)
    expect(await fails(as('main', `update public.roles set is_super = false where key = 'main_admin'`))).toMatch(/cannot be changed/)
  })
  it('a role with members cannot be deleted', async () => {
    expect(await fails(as('main', `delete from public.roles where key = 'volunteer'`))).toMatch(/foreign key/)
  })
})

describe('payments', () => {
  const TS = '2026-09-04T14:52:09.559Z'
  const importPayments = (payments: unknown[]) =>
    as<{ import_orders: { payments_added: number } }>(
      'admin',
      `select public.import_orders($1, 'pay.csv', 1, 0, '[]'::jsonb, '[]'::jsonb, $2::jsonb)`,
      [campaignId, JSON.stringify(payments)],
    )
  const count = async (who: Who) =>
    (await as<{ n: number }>(who, `select count(*)::int as n from public.payments where campaign_id = $1`, [campaignId])).rows[0].n

  it('adding orders saves payment details, once per form response', async () => {
    const first = await importPayments([
      { roll_no: 'PGP26-001', source_timestamp: TS, paid_to: 'Animesh', amount_paid: 1398, txn_id: '512345678901', screenshot_url: 'https://drive.google.com/x' },
      { roll_no: 'PGP26-999', source_timestamp: TS, paid_to: 'Ekta', amount_paid: 699, txn_id: 'T9' },
    ])
    expect(first.rows[0].import_orders.payments_added).toBe(1) // PGP26-999 has no items in this round
    const again = await importPayments([{ roll_no: 'PGP26-001', source_timestamp: TS, paid_to: 'Animesh', amount_paid: 1398 }])
    expect(again.rows[0].import_orders.payments_added).toBe(0)
    // the same response from an Excel copy, where the time lost its milliseconds
    const excel = await importPayments([{ roll_no: 'PGP26-001', source_timestamp: '2026-09-04T14:52:09Z', paid_to: 'Animesh', amount_paid: 1398 }])
    expect(excel.rows[0].import_orders.payments_added).toBe(0)
  })
  it('only roles with the Payments page can see them', async () => {
    expect(await count('admin')).toBe(0)
    expect(await count('ops')).toBe(0)
    expect(await count('main')).toBe(1)
  })
  it('ticking needs "Check payments" and records who and when', async () => {
    await as('admin', `update public.payments set status = 'received' where campaign_id = $1`, [campaignId])
    let r = await db.query<{ status: string }>(`select status from public.payments where campaign_id = $1`, [campaignId])
    expect(r.rows[0].status).toBe('unchecked')

    await as('main', `insert into public.role_permissions (role_key, permission) values ('admin', 'page_payments'), ('admin', 'check_payments')`)
    expect(await count('admin')).toBe(1)
    await as('admin', `update public.payments set status = 'received' where campaign_id = $1`, [campaignId])
    const done = await db.query<{ status: string; checked_by: string; checked_at: string | null }>(
      `select status, checked_by, checked_at from public.payments where campaign_id = $1`, [campaignId])
    expect(done.rows[0]).toMatchObject({ status: 'received', checked_by: USERS.admin.sub })
    expect(done.rows[0].checked_at).not.toBeNull()

    await as('admin', `update public.payments set status = 'unchecked' where campaign_id = $1`, [campaignId])
    r = await db.query<{ status: string; checked_by: string | null }>(`select status, checked_by from public.payments where campaign_id = $1`, [campaignId])
    expect(r.rows[0]).toMatchObject({ status: 'unchecked', checked_by: null })
  })
  it('payment log entries are hidden from roles without the Payments page', async () => {
    const q = `select count(*)::int as n from public.audit_log where table_name = 'payments'`
    expect((await as<{ n: number }>('ops', q)).rows[0].n).toBe(0)
    expect((await as<{ n: number }>('main', q)).rows[0].n).toBeGreaterThan(0)
  })
  it('only a super admin can remove a payment', async () => {
    await as('admin', `delete from public.payments where campaign_id = $1`, [campaignId])
    expect(await count('main')).toBe(1)
    await as('main', `insert into public.payments (campaign_id, buyer_id, paid_to, amount_paid)
                      select $1, id, 'Ekta', 10 from public.buyers where roll_no = 'PGP26-002'`, [campaignId])
    expect(await count('main')).toBe(2)
    await as('main', `delete from public.payments where campaign_id = $1 and amount_paid = 10`, [campaignId])
    expect(await count('main')).toBe(1)
    await as('main', `delete from public.role_permissions where role_key = 'admin' and permission in ('page_payments', 'check_payments')`)
  })
})

describe('security review fixes (2026-11-23)', () => {
  const asProvider = (email: string, provider: string, sql: string) =>
    db.transaction(async (tx) => {
      await tx.query(`select set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({ sub: '00000000-0000-0000-0000-0000000000cc', email, role: 'authenticated', app_metadata: { provider } }),
      ])
      await tx.exec('set local role authenticated')
      return tx.query<{ r: string | null }>(sql)
    })

  it('only a Google sign-in is recognised as a team member', async () => {
    expect((await asProvider('admin@mdi.ac.in', 'google', `select public.my_role() as r`)).rows[0].r).toBe('admin')
    expect((await asProvider('admin@mdi.ac.in', 'email', `select public.my_role() as r`)).rows[0].r).toBeNull()
    expect((await asProvider('ADMIN@mdi.ac.in', 'google', `select public.my_role() as r`)).rows[0].r).toBe('admin')
  })

  it('a role that can only add orders cannot create an already-received payment', async () => {
    const msg = await fails(
      as('admin', `insert into public.payments (campaign_id, buyer_id, amount_paid, status)
                   select $1, id, 1, 'received' from public.buyers where roll_no = 'PGP26-002'`, [campaignId]),
    )
    expect(msg).toMatch(/row-level security/)
  })

  it('who checked a payment, and who created it, cannot be faked', async () => {
    await as('main', `insert into public.role_permissions (role_key, permission) values ('admin', 'page_payments'), ('admin', 'check_payments')`)
    await as('admin', `insert into public.payments (campaign_id, buyer_id, amount_paid, status, created_by, checked_by)
                       select $1, id, 7, 'received', $2, $2 from public.buyers where roll_no = 'PGP26-002'`, [campaignId, USERS.main.sub])
    let r = await db.query<{ id: string; created_by: string; checked_by: string }>(
      `select id, created_by, checked_by from public.payments where amount_paid = 7`)
    expect(r.rows[0]).toMatchObject({ created_by: USERS.admin.sub, checked_by: USERS.admin.sub })
    // editing the note can't rewrite who checked it
    await as('admin', `update public.payments set note = 'x', checked_by = $1, checked_at = '2020-01-01' where amount_paid = 7`, [USERS.main.sub])
    r = await db.query(`select id, created_by, checked_by from public.payments where amount_paid = 7`)
    expect(r.rows[0].checked_by).toBe(USERS.admin.sub)
    // and the payment can't be moved to another student
    const moved = await fails(as('admin', `update public.payments set buyer_id = (select id from public.buyers where roll_no = 'PGP26-001') where amount_paid = 7`))
    expect(moved).toMatch(/can't be changed/)
    await as('main', `delete from public.payments where amount_paid = 7`)
    await as('main', `delete from public.role_permissions where role_key = 'admin' and permission in ('page_payments', 'check_payments')`)
  })

  it('a round with payments cannot be deleted', async () => {
    const c = await db.query<{ id: string }>(`insert into public.campaigns (name) values ('Pay-only round') returning id`)
    await db.query(`insert into public.payments (campaign_id, buyer_id, amount_paid) select $1, id, 5 from public.buyers where roll_no = 'PGP26-002'`, [c.rows[0].id])
    const msg = await fails(db.query(`delete from public.campaigns where id = $1`, [c.rows[0].id]))
    expect(msg).toMatch(/foreign key/)
    await db.query(`delete from public.payments where campaign_id = $1`, [c.rows[0].id])
    await db.query(`delete from public.campaigns where id = $1`, [c.rows[0].id])
  })

  it('switching a member off needs "Remove team members"', async () => {
    await as('main', `insert into public.members (email, display_name, role) values ('off.test@mdi.ac.in', 'Off', 'ops')`)
    const msg = await fails(as('admin', `update public.members set active = false where email = 'off.test@mdi.ac.in'`))
    expect(msg).toMatch(/can't switch team members off/)
    await as('main', `update public.members set active = false where email = 'off.test@mdi.ac.in'`)
    await as('main', `delete from public.members where email = 'off.test@mdi.ac.in'`)
  })

  it('only a super admin can create a round that starts locked', async () => {
    const msg = await fails(as('admin', `insert into public.campaigns (name, locked) values ('Sneaky locked', true)`))
    expect(msg).toMatch(/super admin/)
  })

  it('names in the log come from the Google identity, not editable profile data', async () => {
    await db.query(`insert into auth.identities (user_id, provider, identity_data) values ($1, 'google', '{"full_name":"Real Ops"}')`, [USERS.ops.sub])
    await db.transaction(async (tx) => {
      await tx.query(`select set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({ sub: USERS.ops.sub, email: USERS.ops.email, role: 'authenticated', app_metadata: { provider: 'google' },
                         user_metadata: { full_name: 'Oliver Joel' } }),
      ])
      await tx.exec('set local role authenticated')
      await tx.query(`select public.link_my_member()`)
    })
    const r = await db.query<{ display_name: string }>(`select display_name from public.members where email = 'ops@mdi.ac.in'`)
    expect(r.rows[0].display_name).toBe('Real Ops')
    await db.query(`update public.members set display_name = 'ops' where email = 'ops@mdi.ac.in'`)
    await db.query(`delete from auth.identities where user_id = $1`, [USERS.ops.sub])
  })
})

describe('usage page', () => {
  it('a super admin sees database size and the biggest tables', async () => {
    const r = await as<{ u: { db_bytes: number; public_bytes: number; tables: { name: string; bytes: number }[]; storage_bytes: number; orders: number } }>(
      'main',
      `select public.usage_stats() as u`,
    )
    const u = r.rows[0].u
    expect(u.db_bytes).toBeGreaterThan(0)
    expect(u.public_bytes).toBeGreaterThan(0)
    expect(u.tables.length).toBeGreaterThan(0)
    expect(u.tables.map((t) => t.name)).toContain('order_items')
    expect(u.storage_bytes).toBe(0) // the stand-in storage rows carry no file sizes
    expect(u.orders).toBeGreaterThan(0)
  })
  it('nobody else can call it', async () => {
    expect(await fails(as('admin', `select public.usage_stats()`))).toMatch(/Only a super admin/)
    expect(await fails(as('ops', `select public.usage_stats()`))).toMatch(/Only a super admin/)
  })
})

describe('locked sales rounds', () => {
  let lockedCampaign: string
  beforeAll(async () => {
    const c = await db.query<{ id: string }>(`insert into public.campaigns (name) values ('Old Round') returning id`)
    lockedCampaign = c.rows[0].id
    const p = await db.query<{ id: string }>(
      `insert into public.products (campaign_id, name, colour, price_inr) values ($1, 'Old Tee', 'Red', 1) returning id`,
      [lockedCampaign],
    )
    await db.query(
      `insert into public.order_items (campaign_id, buyer_id, product_id, size)
       select $1, b.id, $2, 'M' from public.buyers b where b.roll_no = 'PGP26-002'`,
      [lockedCampaign, p.rows[0].id],
    )
  })
  it('only a super admin can lock a round', async () => {
    expect(await fails(as('admin', `update public.campaigns set locked = true where id = $1`, [lockedCampaign]))).toMatch(/super admin/)
    await as('main', `update public.campaigns set locked = true where id = $1`, [lockedCampaign])
  })
  it('a locked round is hidden from everyone except super admins', async () => {
    const seen = async (who: 'admin' | 'ops' | 'main') => {
      const c = await as<{ n: number }>(who, `select count(*)::int as n from public.campaigns where id = $1`, [lockedCampaign])
      const i = await as<{ n: number }>(who, `select count(*)::int as n from public.order_items where campaign_id = $1`, [lockedCampaign])
      return [c.rows[0].n, i.rows[0].n]
    }
    expect(await seen('admin')).toEqual([0, 0])
    expect(await seen('ops')).toEqual([0, 0])
    expect(await seen('main')).toEqual([1, 1])
  })
  it('its activity-log entries are hidden too', async () => {
    const a = await as<{ n: number }>('admin', `select count(*)::int as n from public.audit_log where item_id in (select id from public.order_items where campaign_id = $1)`, [lockedCampaign])
    expect(a.rows[0].n).toBe(0)
  })
  it('a locked round is frozen, even for the super admin', async () => {
    const msg = await fails(as('main', `update public.order_items set size = 'L' where campaign_id = $1`, [lockedCampaign]))
    expect(msg).toMatch(/locked/)
    expect(await fails(as('main', `update public.campaigns set name = 'Renamed' where id = $1`, [lockedCampaign]))).toMatch(/locked/)
  })
  it('unlocking brings it back for everyone', async () => {
    await as('main', `update public.campaigns set locked = false where id = $1`, [lockedCampaign])
    const c = await as<{ n: number }>('ops', `select count(*)::int as n from public.campaigns where id = $1`, [lockedCampaign])
    expect(c.rows[0].n).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// Order form (docs/order-form-plan.md): students sign in, order through RPCs only,
// get nothing from MART tables and see only their own orders.
describe('order form', () => {
  const STUDENT_SHOT = `${USERS.student.sub}/pay-1.jpg`
  let pinkId: string
  let qrId: string
  const details = { name: 'Asha Rao', phone: '+91 98765 43210', roll_no: 'pgp26-500', batch: "PG'26", course: 'PGDM', section: 'B' }
  const item = (over: object = {}) => ({ product_id: productId, size: 'M', print_name: 'Asha', print_batch: "PG'26", ...over })
  const submit = (who: Who, items: unknown[], pay: object = {}, det: object = details) =>
    as<{ submit_order: { items: number; total_inr: number; order_id: string } }>(
      who,
      `select public.submit_order($1, $2::jsonb, $3::jsonb, $4::jsonb)`,
      [campaignId, JSON.stringify(det), JSON.stringify(items), JSON.stringify({ qr_id: qrId, txn_id: '412345678901', screenshot_path: STUDENT_SHOT, ...pay })],
    )

  // every MART table plus the form tables: a student must get nothing from any of them
  const TABLES = [
    'members', 'campaigns', 'products', 'buyers', 'imports', 'order_items', 'handovers', 'notes',
    'spare_stock', 'audit_log', 'roles', 'permissions', 'role_permissions', 'payments',
    'form_orders', 'form_admins', 'form_rounds', 'form_products', 'form_payment_qrs',
  ]

  beforeAll(async () => {
    const pink = await db.query<{ id: string }>(`select id from public.products where name = 'Classic MDI Baby Pink'`)
    pinkId = pink.rows[0].id
    // the super admin adds the form admin (a student account, not a MART member)
    await as('main', `insert into public.form_admins (email) values ('formadmin@mdi.ac.in')`)
  })

  describe('form admins', () => {
    it('only a MART super admin can add form admins, and at most 5', async () => {
      expect(await fails(as('admin', `insert into public.form_admins (email) values ('x@mdi.ac.in')`))).toMatch(/row-level security/)
      expect(await fails(as('formadmin', `insert into public.form_admins (email) values ('x@mdi.ac.in')`))).toMatch(/row-level security/)
      const extra = ['a2', 'a3', 'a4', 'a5'].map((n) => `${n}@mdi.ac.in`)
      for (const e of extra) await as('main', `insert into public.form_admins (email) values ($1)`, [e])
      expect(await fails(as('main', `insert into public.form_admins (email) values ('sixth@mdi.ac.in')`))).toMatch(/at most 5/)
      await as('main', `delete from public.form_admins where email = any($1)`, [extra])
    })
    it('a form admin opens the round, sets products and a live QR', async () => {
      await as('formadmin', `select public.form_admin_set_open($1, true)`, [campaignId])
      await as('formadmin', `select public.form_admin_save_product($1, $2::jsonb)`, [productId, JSON.stringify({ shown: true, allow_custom_size: true, description: 'Classic' })])
      await as('formadmin', `select public.form_admin_save_product($1, $2::jsonb)`, [pinkId, JSON.stringify({ shown: true })])
      const q = await as<{ id: string }>('formadmin', `insert into public.form_payment_qrs (payee_name, image_path) values ('Animesh', 'qr/animesh.png') returning id`)
      qrId = q.rows[0].id
      await as('formadmin', `select public.form_admin_set_active_qr($1)`, [qrId])
    })
    it('a form admin cannot change prices, sizes or names: those stay in MART Orders', async () => {
      const before = await db.query(`select id, name, colour, price_inr, sizes, updated_at from public.products order by id`)
      for (const patch of [{ price_inr: 1 }, { sizes: ['M'] }, { name: 'X' }, { shown: true, price_inr: 699 }]) {
        expect(await fails(as('formadmin', `select public.form_admin_save_product($1, $2::jsonb)`, [pinkId, JSON.stringify(patch)]))).toMatch(/changed in MART Orders/)
      }
      await as('formadmin', `update public.products set price_inr = 1, sizes = '{M}'`) // RLS: touches no rows
      const after = await db.query(`select id, name, colour, price_inr, sizes, updated_at from public.products order by id`)
      expect(after.rows).toEqual(before.rows)
      // nothing the form admin did shows up as a change to MART data
      const a = await db.query<{ n: number }>(`select count(*)::int as n from public.audit_log where actor_email = 'formadmin@mdi.ac.in' and table_name not like 'form\_%'`)
      expect(a.rows[0].n).toBe(0)
    })
    it('students and MART admins cannot use form admin functions', async () => {
      for (const w of ['student', 'admin'] as const) {
        expect(await fails(as(w, `select public.form_admin_set_open($1, false)`, [campaignId]))).toMatch(/Only form admins/)
        expect(await fails(as(w, `select public.form_admin_state()`))).toMatch(/Only form admins/)
      }
      expect(await fails(as('student', `insert into public.form_payment_qrs (payee_name, image_path) values ('Me', 'x.png')`))).toMatch(/row-level security/)
    })
  })

  describe('order deadline (countdown on the form)', () => {
    const deadline = async (who: Who) =>
      (await as<{ d: string | null }>(who, `select public.form_deadline()::text as d`)).rows[0].d
    it('none at first; a form admin sets it and students read it; clearing it removes it', async () => {
      expect(await deadline('student')).toBeNull()
      await as('formadmin', `update public.form_rounds set closes_at = '2026-12-20 18:00+05:30' where campaign_id = $1`, [campaignId])
      expect(new Date((await deadline('student'))!.replace(' ', 'T').replace(/\+00$/, 'Z')).toISOString()).toBe('2026-12-20T12:30:00.000Z')
      await as('formadmin', `update public.form_rounds set closes_at = null where campaign_id = $1`, [campaignId])
      expect(await deadline('student')).toBeNull()
    })
    const anonDeadline = () => db.transaction(async (tx) => {
      await tx.exec('set local role anon')
      return (await tx.query<{ d: string | null }>(`select public.form_deadline()::text as d`)).rows[0].d
    })
    it("students cannot change it; the sign-in page (signed out) can read it, but can't change it either", async () => {
      await as('student', `update public.form_rounds set closes_at = now() where campaign_id = $1`, [campaignId])
      const r = await db.query<{ closes_at: string | null }>(`select closes_at from public.form_rounds where campaign_id = $1`, [campaignId])
      expect(r.rows[0].closes_at).toBeNull()
      expect(await anonDeadline()).toBeNull()
      await as('formadmin', `update public.form_rounds set closes_at = '2026-12-20 18:00+05:30' where campaign_id = $1`, [campaignId])
      expect(await anonDeadline()).not.toBeNull()
      expect(await fails(db.transaction(async (tx) => {
        await tx.exec('set local role anon')
        await tx.query(`update public.form_rounds set closes_at = null`)
      }))).toMatch(/permission denied/)
      await as('formadmin', `update public.form_rounds set closes_at = null where campaign_id = $1`, [campaignId])
    })
    it("a closed round, or a team-only round for a non-member, shows no deadline", async () => {
      await as('formadmin', `update public.form_rounds set closes_at = now() + interval '2 days' where campaign_id = $1`, [campaignId])
      await as('formadmin', `update public.form_rounds set team_only = true where campaign_id = $1`, [campaignId])
      expect(await deadline('student')).toBeNull()
      expect(await deadline('ops')).not.toBeNull()
      expect(await anonDeadline()).toBeNull()
      await as('formadmin', `update public.form_rounds set team_only = false where campaign_id = $1`, [campaignId])
      await as('formadmin', `select public.form_admin_set_open($1, false)`, [campaignId])
      expect(await deadline('student')).toBeNull()
      await as('formadmin', `select public.form_admin_set_open($1, true)`, [campaignId])
      await as('formadmin', `update public.form_rounds set closes_at = null where campaign_id = $1`, [campaignId])
    })
  })

  describe('form theme (super admins only)', () => {
    const look = () => db.transaction(async (tx) => {
      await tx.exec('set local role anon')
      return (await tx.query<{ form_look: string }>(`select public.form_look()`)).rows[0].form_look
    })
    it('starts as tees and anyone, signed in or not, can read the open round look', async () => {
      expect(await look()).toBe('tees')
      const r = await as<{ form_look: string }>('student', `select public.form_look()`)
      expect(r.rows[0].form_look).toBe('tees')
    })
    it('a super admin switches the round to hoodies and back', async () => {
      await as('main', `select public.form_set_theme($1, 'hoodies')`, [campaignId])
      expect(await look()).toBe('hoodies')
      await as('main', `select public.form_set_theme($1, 'tees')`, [campaignId])
      expect(await look()).toBe('tees')
    })
    it('form admins, MART admins and students cannot change it, directly or through the function', async () => {
      for (const w of ['formadmin', 'admin', 'student'] as const) {
        expect(await fails(as(w, `select public.form_set_theme($1, 'hoodies')`, [campaignId]))).toMatch(/Only MART super admins/)
      }
      expect(await fails(as('formadmin', `update public.form_rounds set theme = 'hoodies' where campaign_id = $1`, [campaignId]))).toMatch(/Only MART super admins/)
      // other round settings still work for the form admin
      await as('formadmin', `update public.form_rounds set intro = 'Collect from MART' where campaign_id = $1`, [campaignId])
      expect(await look()).toBe('tees')
    })
    it('a session that is not a Google sign-in counts as a person too, not as the SQL Editor', async () => {
      // e.g. if email sign-in were ever switched on: no Google email, so not a super admin, and refused
      const claims = { sub: USERS.main.sub, email: USERS.main.email, role: 'authenticated', app_metadata: { provider: 'email' } }
      expect(await fails(db.transaction(async (tx) => {
        await tx.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)])
        await tx.query(`update public.form_rounds set theme = 'hoodies' where campaign_id = $1`, [campaignId])
      }))).toMatch(/Only MART super admins/)
    })
    it('only known themes', async () => {
      expect(await fails(as('main', `select public.form_set_theme($1, 'neon')`, [campaignId]))).toMatch(/Unknown theme/)
      expect(await fails(db.query(`update public.form_rounds set theme = 'neon' where campaign_id = $1`, [campaignId]))).toMatch(/check constraint/)
    })
  })

  describe('a student orders', () => {
    it('reads the open round, shown products and live QR', async () => {
      const r = await as<{ get_order_form: { round: { item_cap: number }; products: { id: string }[]; qr: { id: string } } }>('student', `select public.get_order_form()`)
      const f = r.rows[0].get_order_form
      expect(f.round.item_cap).toBe(6)
      expect(f.products.map((p) => p.id).sort()).toEqual([productId, pinkId].sort())
      expect(f.qr.id).toBe(qrId)
    })
    it('uploads a screenshot only into their own folder', async () => {
      await as('student', `insert into storage.objects (bucket_id, name) values ('payment-screenshots', $1)`, [STUDENT_SHOT])
      expect(await fails(as('student', `insert into storage.objects (bucket_id, name) values ('payment-screenshots', $1)`, [`${USERS.student2.sub}/x.jpg`]))).toMatch(/row-level security/)
      expect(await fails(as('student', `insert into storage.objects (bucket_id, name) values ('form-assets', 'qr/fake.png')`))).toMatch(/row-level security/)
    })
    it('refuses bad orders', async () => {
      const seven = Array.from({ length: 7 }, () => item())
      expect(await fails(submit('student', seven))).toMatch(/At most 6 items/)
      expect(await fails(submit('student', []))).toMatch(/at least one item/)
      expect(await fails(submit('student', [item({ product_id: pinkId, size: 'XXXXL' })]))).toMatch(/pick a size/)
      expect(await fails(submit('student', [item({ size: 'M<script>' })]))).toMatch(/pick a size/) // custom sizes: plain text only
      expect(await fails(submit('student', [item({ product_id: pinkId, size: 'Chest 38' })]))).toMatch(/pick a size/) // no custom sizes for pink
      expect(await fails(submit('student', [item({ print_name: 'ASHA\u0007' })]))).toMatch(/name on the back/) // control characters
      expect(await fails(submit('student', [item({ print_name: 'ABCDEFGHIJKLM' })]))).toMatch(/name on the back/) // 13 > 12
      expect(await fails(submit('student', [item({ print_batch: 'Batch 26' })]))).toMatch(/batch to print/)
      expect(await fails(submit('student', [item({ print_batch: "PG'2015" })]))).toMatch(/batch to print/)
      expect(await fails(submit('student', [item({ print_batch: '' })]))).toMatch(/batch to print/)
      expect(await fails(submit('student', [item()], {}, { ...details, phone: '12345' }))).toMatch(/10-digit/)
      expect(await fails(submit('student', [item()], {}, { ...details, section: 'Z' }))).toMatch(/section/)
      expect(await fails(submit('student', [item()], { txn_id: '' }))).toMatch(/transaction ID/)
      expect(await fails(submit('student', [item()], { screenshot_path: `${USERS.student.sub}/missing.jpg` }))).toMatch(/screenshot/)
      expect(await fails(submit('student', [item()], { qr_id: '00000000-0000-0000-0000-0000000000ff' }))).toMatch(/QR/)
      // a roll number already belonging to someone else (imported with another email)
      expect(await fails(submit('student', [item()], {}, { ...details, roll_no: 'PGP26-001' }))).toMatch(/different email/)
      // nothing was saved by any of these
      const n = await db.query<{ n: number }>(`select count(*)::int as n from public.form_orders`)
      expect(n.rows[0].n).toBe(0)
    })
    it('refuses anyone not signed in with an @mdi.ac.in Google account', async () => {
      const pw = { sub: USERS.student.sub, email: USERS.student.email, role: 'authenticated', app_metadata: { provider: 'email' } }
      expect(await fails(asClaims(pw, `select public.get_order_form()`))).toMatch(/Sign in/)
      const gmail = { sub: '00000000-0000-0000-0000-0000000000aa', email: 'x@gmail.com', role: 'authenticated', app_metadata: { provider: 'google' } }
      expect(await fails(asClaims(gmail, `select public.get_order_form()`))).toMatch(/Sign in/)
    })
    it('saves buyer, one item per row and a payment in one go; the total comes from the database', async () => {
      const r = await submit('student', [item({ print_name: 'ib028 #1!' }), item({ product_id: pinkId, size: 'xxs', print_name: null })])
      expect(r.rows[0].submit_order).toMatchObject({ items: 2, total_inr: 699 + 699 })
      const items = await db.query<{ size: string; print_name: string | null; batch: string; source_slot: number }>(
        `select i.size, i.print_name, i.batch, i.source_slot from public.order_items i join public.buyers b on b.id = i.buyer_id
          where b.roll_no = 'PGP26-500' order by i.source_slot`)
      expect(items.rows).toEqual([
        { size: 'M', print_name: 'IB028 #1!', batch: "PG'26", source_slot: 1 }, // numbers and symbols print as typed
        { size: 'XXS', print_name: null, batch: "PG'26", source_slot: 2 },
      ])
      const b = await db.query<{ phone: string; user_id: string; email: string }>(`select phone, user_id, email from public.buyers where roll_no = 'PGP26-500'`)
      expect(b.rows[0]).toEqual({ phone: '9876543210', user_id: USERS.student.sub, email: 'student@mdi.ac.in' })
      const pay = await db.query<{ amount_paid: number; paid_to: string; status: string; txn_id: string }>(
        `select amount_paid, paid_to, status, txn_id from public.payments where screenshot_path = $1`, [STUDENT_SHOT])
      expect(pay.rows[0]).toEqual({ amount_paid: 1398, paid_to: 'Animesh', status: 'unchecked', txn_id: '412345678901' })
    })
    it('shows up in MART Orders straight away, with the student in the activity log', async () => {
      const r = await as<{ n: number }>('ops', `select count(*)::int as n from public.order_items where form_order_id is not null`)
      expect(r.rows[0].n).toBe(2)
      const a = await as<{ n: number }>('admin', `select count(*)::int as n from public.audit_log where table_name = 'order_items' and action = 'INSERT' and actor_email = 'student@mdi.ac.in'`)
      expect(a.rows[0].n).toBe(2)
    })
    it("the uploaded screenshot can't be swapped afterwards, even by a super admin", async () => {
      const msg = await fails(as('main', `update public.payments set screenshot_path = 'someone-else/x.jpg' where screenshot_path = $1`, [STUDENT_SHOT]))
      expect(msg).toMatch(/can't be changed/)
    })
    it('the same transaction ID cannot be used twice', async () => {
      expect(await fails(submit('student', [item()]))).toMatch(/already used/)
    })
    it("No batch and an alum's own batch (PG' and two digits) are saved as the vendor should print them", async () => {
      const shot = `${USERS.student.sub}/pay-batch.jpg`
      await as('student', `insert into storage.objects (bucket_id, name) values ('payment-screenshots', $1)`, [shot])
      await submit('student', [item({ print_batch: 'no batch' }), item({ print_batch: " pg'15 " })], { txn_id: 'BATCHTXN0001', screenshot_path: shot })
      const r = await db.query<{ batch: string }>(
        `select i.batch from public.order_items i join public.form_orders o on o.id = i.form_order_id
           join public.payments p on p.id = o.payment_id where p.txn_id = 'BATCHTXN0001' order by i.source_slot`)
      expect(r.rows.map((x) => x.batch)).toEqual(['No batch', "PG'15"])
      // take this order out again: later tests count the student's orders
      await db.exec(`
        create temp table t_o as select o.id, o.payment_id from public.form_orders o join public.payments p on p.id = o.payment_id where p.txn_id = 'BATCHTXN0001';
        delete from public.order_items where form_order_id in (select id from t_o);
        delete from public.form_orders where id in (select id from t_o);
        delete from public.payments where id in (select payment_id from t_o);
        delete from storage.objects where name = '${shot}';
        drop table t_o;`)
    })
    it("the student's own batch can be No batch or another PG' batch, like the printed one", async () => {
      expect(await fails(submit('student', [item()], { txn_id: 'SBATCHTXN0009' }, { ...details, batch: 'Batch 26' }))).toMatch(/Pick your batch/)
      expect(await fails(submit('student', [item()], { txn_id: 'SBATCHTXN0009' }, { ...details, batch: "PG'2015" }))).toMatch(/Pick your batch/)
      expect(await fails(submit('student', [item()], { txn_id: 'SBATCHTXN0009' }, { ...details, batch: '' }))).toMatch(/Pick your batch/)
      for (const [i, [sent, saved]] of [['no batch', 'No batch'], [" pg'15 ", "PG'15"]].entries()) {
        const shot = `${USERS.student.sub}/pay-sbatch-${i}.jpg`
        const txn = `SBATCHTXN000${i}`
        await as('student', `insert into storage.objects (bucket_id, name) values ('payment-screenshots', $1)`, [shot])
        await submit('student', [item()], { txn_id: txn, screenshot_path: shot }, { ...details, batch: sent })
        const r = await db.query<{ batch: string }>(
          `select b.batch from public.buyers b join public.payments p on p.buyer_id = b.id where p.txn_id = $1`, [txn])
        expect(r.rows[0].batch).toBe(saved)
        // take this order out again: later tests count the student's orders
        await db.exec(`
          create temp table t_o as select o.id, o.payment_id from public.form_orders o join public.payments p on p.id = o.payment_id where p.txn_id = '${txn}';
          delete from public.order_items where form_order_id in (select id from t_o);
          delete from public.form_orders where id in (select id from t_o);
          delete from public.payments where id in (select payment_id from t_o);
          delete from storage.objects where name = '${shot}';
          drop table t_o;`)
      }
      await db.exec(`update public.buyers set batch = 'PG''26' where user_id = '${USERS.student.sub}'`)
    })
    it('a closed round takes no orders', async () => {
      await as('formadmin', `select public.form_admin_set_open($1, false)`, [campaignId])
      expect(await fails(submit('student', [item()], { txn_id: 'NEWTXN123456' }))).toMatch(/closed/)
      await as('formadmin', `select public.form_admin_set_open($1, true)`, [campaignId])
    })
    it('a MART-team-only round is hidden from students and refuses their orders; team members can order', async () => {
      await as('formadmin', `update public.form_rounds set team_only = true where campaign_id = $1`, [campaignId])
      type F = { get_order_form: { round: { team_only: boolean } | null; products: unknown[]; team_only_round_open: boolean } }
      const s = (await as<F>('student', `select public.get_order_form()`)).rows[0].get_order_form
      expect(s).toMatchObject({ round: null, products: [], team_only_round_open: true })
      expect(await fails(submit('student', [item()], { txn_id: 'TEAMTXN00001' }))).toMatch(/MART team only/)

      const o = (await as<F>('ops', `select public.get_order_form()`)).rows[0].get_order_form
      expect(o.round?.team_only).toBe(true)
      expect(o.products).toHaveLength(2)
      const shot = `${USERS.ops.sub}/team.jpg`
      await as('ops', `insert into storage.objects (bucket_id, name) values ('payment-screenshots', $1)`, [shot])
      const r = await submit('ops', [item({ print_name: 'OPS' })], { txn_id: 'TEAMTXN00002', screenshot_path: shot },
        { ...details, name: 'Ops Member', roll_no: 'PGP26-777' })
      expect(r.rows[0].submit_order.items).toBe(1)

      await as('formadmin', `update public.form_rounds set team_only = false where campaign_id = $1`, [campaignId])
      const again = (await as<F>('student', `select public.get_order_form()`)).rows[0].get_order_form
      expect(again.round).not.toBeNull()
    })
  })

  describe('discounts for listed emails (e.g. MART members)', () => {
    type F = { get_order_form: { round: { discount_pct: number; item_cap: number; discount_items: number | null }; products: { colour: string; price_inr: number; list_price_inr: number }[] } }
    const form = async (who: Who) => (await as<F>(who, `select public.get_order_form()`)).rows[0].get_order_form
    const setList = (who: Who, pct: number, emails: string[], max = 2, prices: Record<string, unknown> = {}) =>
      as<{ n: number }>(who, `select public.form_admin_set_discounts($1, $2, $3::text[], $4, $5::jsonb) n`, [campaignId, pct, emails, max, JSON.stringify(prices)])

    it('the price is the full price less the percentage, rounded up to the next 20 rupees', async () => {
      const r = await db.query<{ a: number; b: number; c: number; d: number; e: number; f: number }>(
        `select public.form_price(1199, 10) a, public.form_price(1299, 10) b, public.form_price(699, 10) c,
                public.form_price(1049, 10) d, public.form_price(1199, 0) e, public.form_price(0, 10) f`)
      expect(r.rows[0]).toEqual({ a: 1080, b: 1180, c: 640, d: 960, e: 1199, f: 0 })
    })
    it('only form admins see and change the list; it is tidied and checked', async () => {
      for (const w of ['student', 'admin'] as const) {
        expect(await fails(setList(w, 10, ['student@mdi.ac.in']))).toMatch(/Only form admins/)
        expect(await fails(as(w, `select public.form_admin_discounts($1)`, [campaignId]))).toMatch(/Only form admins/)
      }
      expect(await fails(as('student', `select * from public.form_discounts`))).toMatch(/permission denied/)
      expect(await fails(as('student', `select public.form_discount_pct($1)`, [campaignId]))).toMatch(/permission denied/)
      expect(await fails(setList('formadmin', 0, []))).toMatch(/between 1% and 90%/)
      expect(await fails(setList('formadmin', 95, []))).toMatch(/between 1% and 90%/)
      expect(await fails(setList('formadmin', 10, [], 0))).toMatch(/between 1 and 6/)
      expect(await fails(setList('formadmin', 10, [], 7))).toMatch(/between 1 and 6/)
      expect(await fails(setList('formadmin', 10, ['student@mdi.ac.in', 'not an email']))).toMatch(/Not an email ID: not an email/)
      const n = await setList('formadmin', 10, [' Student@MDI.ac.in ', 'x@mdi.ac.in', '', 'x@mdi.ac.in'])
      expect(n.rows[0].n).toBe(2)
      const d = await as<{ form_admin_discounts: { pct: number; emails: string[] } }>('formadmin', `select public.form_admin_discounts($1)`, [campaignId])
      expect(d.rows[0].form_admin_discounts).toEqual({ pct: 10, max_items: 2, prices: {}, emails: ['student@mdi.ac.in', 'x@mdi.ac.in'] })
    })
    it('a listed student sees the lower prices; everyone else sees the full price', async () => {
      const s = await form('student')
      expect(s.round.discount_pct).toBe(10)
      expect(s.products.map((p) => [p.price_inr, p.list_price_inr])).toEqual([[640, 699], [640, 699]])
      const o = await form('student2')
      expect(o.round.discount_pct).toBe(0)
      expect(o.products.map((p) => [p.price_inr, p.list_price_inr])).toEqual([[699, 699], [699, 699]])
    })
    it('a listed student may order the round limit (6), with the discount on at most 2 items', async () => {
      expect((await form('student')).round).toMatchObject({ item_cap: 6, discount_items: 2 })
      expect((await form('student2')).round).toMatchObject({ item_cap: 6, discount_items: null })
      expect(await fails(submit('student', Array.from({ length: 7 }, () => item()), { txn_id: 'DISCTXN00003' }))).toMatch(/At most 6 items/)
      // how many items get the discount is set with the list
      await setList('formadmin', 10, ['student@mdi.ac.in', 'x@mdi.ac.in'], 3)
      expect((await form('student')).round.discount_items).toBe(3)
      await setList('formadmin', 10, ['student@mdi.ac.in', 'x@mdi.ac.in'], 2)
    })
    it('the database charges the discounted total and saves what each item cost', async () => {
      // orders before the discount keep the product's price (no per-item price saved)
      const before = await db.query<{ n: number }>(`select count(*)::int n from public.order_items where price_inr is not null`)
      expect(before.rows[0].n).toBe(0)
      const shot = `${USERS.student.sub}/pay-disc.jpg`
      await as('student', `insert into storage.objects (bucket_id, name) values ('payment-screenshots', $1)`, [shot])
      // 3 items, discount on 2: the dearer pink (1299 -> 1180) and the first navy (699 -> 640); the second navy in full
      await db.query(`update public.products set price_inr = 1299 where id = $1`, [pinkId])
      const r = await submit('student', [item(), item(), item({ product_id: pinkId })], { txn_id: 'DISCTXN00001', screenshot_path: shot })
      await db.query(`update public.products set price_inr = 699 where id = $1`, [pinkId])
      expect(r.rows[0].submit_order.total_inr).toBe(640 + 699 + 1180)
      const pay = await db.query<{ amount_paid: number; total_inr: number }>(
        `select p.amount_paid, o.total_inr from public.payments p join public.form_orders o on o.payment_id = p.id where p.txn_id = 'DISCTXN00001'`)
      expect(pay.rows[0]).toEqual({ amount_paid: 2519, total_inr: 2519 })
      const items = await db.query<{ price_inr: number | null }>(
        `select i.price_inr from public.order_items i join public.form_orders o on o.id = i.form_order_id
           join public.payments p on p.id = o.payment_id where p.txn_id = 'DISCTXN00001' order by i.source_slot`)
      expect(items.rows.map((x) => x.price_inr)).toEqual([640, null, 1180])
      // the change to the list is in the activity log
      const log = await db.query<{ n: number }>(`select count(*)::int n from public.audit_log where table_name = 'form_discounts' and actor_email = 'formadmin@mdi.ac.in'`)
      expect(log.rows[0].n).toBe(2)
      // take this order out again: later tests count the student's orders
      await db.exec(`
        create temp table t_o as select o.id, o.payment_id from public.form_orders o join public.payments p on p.id = o.payment_id where p.txn_id = 'DISCTXN00001';
        delete from public.order_items where form_order_id in (select id from t_o);
        delete from public.form_orders where id in (select id from t_o);
        delete from public.payments where id in (select payment_id from t_o);
        delete from storage.objects where name = '${shot}';
        drop table t_o;`)
    })
    it('a member price can be set outright per full price (e.g. 699 -> 599), and it is checked', async () => {
      const emails = ['student@mdi.ac.in', 'x@mdi.ac.in']
      for (const bad of [{ 699: 699 }, { 699: 0 }, { 699: 599.5 }, { 699: '599' }, { abc: 5 }, { 699: -1 }]) {
        expect(await fails(setList('formadmin', 10, emails, 2, bad)), JSON.stringify(bad)).toMatch(/member price for ₹.* below/)
      }
      expect(await fails(as('formadmin', `select public.form_admin_set_discounts($1, 10, '{}'::text[], 2, '[1]'::jsonb)`, [campaignId]))).toMatch(/Member prices must be/)
      await setList('formadmin', 10, emails, 2, { 699: 599, 1299: 999 })
      const d = await as<{ form_admin_discounts: { prices: Record<string, number> } }>('formadmin', `select public.form_admin_discounts($1)`, [campaignId])
      expect(d.rows[0].form_admin_discounts.prices).toEqual({ 699: 599, 1299: 999 })
      expect((await form('student')).products.map((p) => [p.price_inr, p.list_price_inr])).toEqual([[599, 699], [599, 699]])
      expect((await form('student2')).products.map((p) => p.price_inr)).toEqual([699, 699])
      // the database charges it too (2 discounted, 1 in full)
      const shot = `${USERS.student.sub}/pay-mp.jpg`
      await as('student', `insert into storage.objects (bucket_id, name) values ('payment-screenshots', $1)`, [shot])
      const r = await submit('student', [item(), item(), item()], { txn_id: 'DISCTXN00005', screenshot_path: shot })
      expect(r.rows[0].submit_order.total_inr).toBe(599 + 599 + 699)
      await db.exec(`
        create temp table t_o as select o.id, o.payment_id from public.form_orders o join public.payments p on p.id = o.payment_id where p.txn_id = 'DISCTXN00005';
        delete from public.order_items where form_order_id in (select id from t_o);
        delete from public.form_orders where id in (select id from t_o);
        delete from public.payments where id in (select payment_id from t_o);
        delete from storage.objects where name = '${shot}';
        drop table t_o;`)
      // a price without a member price uses the percentage; clearing the prices goes back to the percentage
      await setList('formadmin', 10, emails, 2, { 1299: 999 })
      expect((await form('student')).products[0].price_inr).toBe(640)
      await setList('formadmin', 10, emails)
    })
    it('the discount is for 2 items per student across all their orders, not per order', async () => {
      const shot = `${USERS.student.sub}/pay-per.jpg`
      await as('student', `insert into storage.objects (bucket_id, name) values ('payment-screenshots', $1)`, [shot])
      expect(await fails(as('student', `select public.form_discount_used($1)`, [campaignId]))).toMatch(/permission denied/)
      // 1st order: 1 item, discounted; 1 discounted item left
      expect((await submit('student', [item()], { txn_id: 'PERTXN00001', screenshot_path: shot })).rows[0].submit_order.total_inr).toBe(640)
      expect((await form('student')).round.discount_items).toBe(1)
      // 2nd order: 2 items, the discount on only 1
      expect((await submit('student', [item(), item()], { txn_id: 'PERTXN00002', screenshot_path: shot })).rows[0].submit_order.total_inr).toBe(640 + 699)
      expect((await form('student')).round.discount_items).toBe(0)
      // 3rd order (MART has checked the first two, so the "3 waiting" limit doesn't stop it): all at the full price
      await db.query(`update public.payments set status = 'received' where txn_id in ('PERTXN00001', 'PERTXN00002')`)
      expect((await submit('student', [item()], { txn_id: 'PERTXN00003', screenshot_path: shot })).rows[0].submit_order.total_inr).toBe(699)
      // not on the list: no discount at all
      expect((await form('student2')).round.discount_items).toBe(null)
      await db.exec(`
        create temp table t_o as select o.id, o.payment_id from public.form_orders o join public.payments p on p.id = o.payment_id where p.txn_id like 'PERTXN%';
        delete from public.order_items where form_order_id in (select id from t_o);
        delete from public.form_orders where id in (select id from t_o);
        delete from public.payments where id in (select payment_id from t_o);
        delete from storage.objects where name = '${shot}';
        drop table t_o;`)
      expect((await form('student')).round.discount_items).toBe(2)
    })
    it('a new percentage applies at once, and an empty list ends the discount', async () => {
      await setList('formadmin', 20, ['student@mdi.ac.in'])
      expect((await form('student')).products[0].price_inr).toBe(560)
      expect(await setList('formadmin', 20, []).then((r) => r.rows[0].n)).toBe(0)
      const s = await form('student')
      expect(s.round.discount_pct).toBe(0)
      expect(s.products[0].price_inr).toBe(699)
    })
  })

  describe('a special discount for one person (₹ off per item)', () => {
    type F = { get_order_form: { round: { discount_pct: number; special_off_inr: number | null; discount_items: number | null }; products: { price_inr: number; list_price_inr: number }[] } }
    const form = async (who: Who) => (await as<F>(who, `select public.get_order_form()`)).rows[0].get_order_form
    const setSpecial = (who: Who, email: string, off: number | null, max = 2, note: string | null = null) =>
      as(who, `select public.form_admin_set_special_discount($1, $2, $3, $4, $5)`, [campaignId, email, off, max, note])
    const list = async () =>
      (await as<{ l: unknown[] }>('formadmin', `select public.form_admin_special_discounts($1) l`, [campaignId])).rows[0].l

    it('only form admins see and change it, and it is checked', async () => {
      for (const w of ['student', 'admin'] as const) {
        expect(await fails(setSpecial(w, 'student@mdi.ac.in', 100))).toMatch(/Only form admins/)
        expect(await fails(as(w, `select public.form_admin_special_discounts($1)`, [campaignId]))).toMatch(/Only form admins/)
      }
      expect(await fails(as('student', `select * from public.form_special_discounts`))).toMatch(/permission denied/)
      expect(await fails(as('student', `select public.form_special_used($1)`, [campaignId]))).toMatch(/permission denied/)
      expect(await fails(setSpecial('formadmin', 'not an email', 100))).toMatch(/Not an email ID/)
      expect(await fails(setSpecial('formadmin', 'student@mdi.ac.in', 0))).toMatch(/at least ₹1/)
      expect(await fails(setSpecial('formadmin', 'student@mdi.ac.in', 100, 7))).toMatch(/between 1 and 6/)
      await setSpecial('formadmin', ' Student@MDI.ac.in ', 100, 2, ' Sponsor ')
      expect(await list()).toEqual([{ email: 'student@mdi.ac.in', off_inr: 100, max_items: 2, note: 'Sponsor' }])
      const log = await db.query<{ n: number }>(`select count(*)::int n from public.audit_log where table_name = 'form_special_discounts'`)
      expect(log.rows[0].n).toBe(1)
    })
    it('replaces the member price, on its own limit across orders, and the database charges it', async () => {
      // also on the member list (20%): the special discount wins for this person
      await as('formadmin', `select public.form_admin_set_discounts($1, 20, $2::text[], 2, '{}'::jsonb)`, [campaignId, ['student@mdi.ac.in']])
      const s = await form('student')
      expect(s.round).toMatchObject({ discount_pct: 0, special_off_inr: 100, discount_items: 2 })
      expect(s.products.map((p) => [p.price_inr, p.list_price_inr])).toEqual([[599, 699], [599, 699]])
      expect((await form('student2')).round).toMatchObject({ discount_pct: 0, special_off_inr: null, discount_items: null })

      const shot = `${USERS.student.sub}/pay-special.jpg`
      await as('student', `insert into storage.objects (bucket_id, name) values ('payment-screenshots', $1)`, [shot])
      // 3 items: ₹100 off on 2, the third in full
      const r = await submit('student', [item(), item(), item()], { txn_id: 'SPECTXN00001', screenshot_path: shot })
      expect(r.rows[0].submit_order.total_inr).toBe(599 + 599 + 699)
      const items = await db.query<{ price_inr: number | null; special_off_inr: number | null }>(
        `select i.price_inr, i.special_off_inr from public.order_items i join public.form_orders o on o.id = i.form_order_id
           join public.payments p on p.id = o.payment_id where p.txn_id = 'SPECTXN00001' order by i.source_slot`)
      expect(items.rows).toEqual([{ price_inr: 599, special_off_inr: 100 }, { price_inr: 599, special_off_inr: 100 }, { price_inr: null, special_off_inr: null }])
      // used up: the next order is in full
      expect((await form('student')).round.discount_items).toBe(0)
      await db.query(`update public.payments set status = 'received' where txn_id = 'SPECTXN00001'`)
      expect((await submit('student', [item()], { txn_id: 'SPECTXN00002', screenshot_path: shot })).rows[0].submit_order.total_inr).toBe(699)

      // removed: back to the member price, and the special items don't use up the member limit
      await setSpecial('formadmin', 'student@mdi.ac.in', null)
      expect(await list()).toEqual([])
      const m = await form('student')
      expect(m.round).toMatchObject({ discount_pct: 20, special_off_inr: null, discount_items: 2 })
      expect(m.products[0].price_inr).toBe(560)

      await as('formadmin', `select public.form_admin_set_discounts($1, 20, '{}'::text[], 2, '{}'::jsonb)`, [campaignId])
      await db.exec(`
        create temp table t_o as select o.id, o.payment_id from public.form_orders o join public.payments p on p.id = o.payment_id where p.txn_id like 'SPECTXN%';
        delete from public.order_items where form_order_id in (select id from t_o);
        delete from public.form_orders where id in (select id from t_o);
        delete from public.payments where id in (select payment_id from t_o);
        delete from storage.objects where name = '${shot}';
        drop table t_o;`)
    })
  })

  describe('an optional delivery address at checkout', () => {
    const me = async () => (await as<{ get_order_form: { me: { address: string | null } | null } }>('student', `select public.get_order_form()`)).rows[0].get_order_form.me
    const addr = async () => (await db.query<{ a: string | null }>(`select address a from public.buyers where roll_no = 'PGP26-500'`)).rows[0].a
    const order = async (txn: string, address: unknown) => {
      const shot = `${USERS.student.sub}/pay-${txn}.jpg`
      await as('student', `insert into storage.objects (bucket_id, name) values ('payment-screenshots', $1)`, [shot])
      await submit('student', [item()], { txn_id: txn, screenshot_path: shot }, { ...details, address })
      // take it out again: later tests count the student's orders
      await db.exec(`
        create temp table t_o as select o.id, o.payment_id from public.form_orders o join public.payments p on p.id = o.payment_id where p.txn_id = '${txn}';
        delete from public.order_items where form_order_id in (select id from t_o);
        delete from public.form_orders where id in (select id from t_o);
        delete from public.payments where id in (select payment_id from t_o);
        delete from storage.objects where name = '${shot}';
        drop table t_o;`)
    }
    it('is saved on the student record as one line, and filled in on the next visit', async () => {
      await order('ADDRTXN00001', '  Flat 2, Tower B\n Sector 45 \r\n Gurugram 122003  ')
      expect(await addr()).toBe('Flat 2, Tower B, Sector 45, Gurugram 122003')
      expect((await me())?.address).toBe('Flat 2, Tower B, Sector 45, Gurugram 122003')
    })
    it('left blank (or missing) on a later order, it is cleared', async () => {
      await order('ADDRTXN00002', '   ')
      expect(await addr()).toBeNull()
      await order('ADDRTXN00003', 'Hostel? no: C-12, DLF Phase 1, Gurugram')
      await order('ADDRTXN00004', undefined)
      expect(await addr()).toBeNull()
    })
    it('is at most 300 characters', async () => {
      expect(await fails(submit('student', [item()], { txn_id: 'ADDRTXN00005' }, { ...details, address: 'x'.repeat(301) }))).toMatch(/at most 300/)
      expect(await fails(db.query(`update public.buyers set address = '' where roll_no = 'PGP26-500'`))).toMatch(/check constraint/)
    })
  })

  describe('a student sees only their own orders', () => {
    it('my_orders lists the order with its items and statuses', async () => {
      const r = await as<{ my_orders: { total_inr: number; payment_status: string; items: { status: string; size: string }[] }[] }>('student', `select public.my_orders()`)
      expect(r.rows[0].my_orders).toHaveLength(1)
      const o = r.rows[0].my_orders[0]
      expect(o).toMatchObject({ total_inr: 1398, payment_status: 'unchecked' })
      expect(o.items.map((i) => [i.size, i.status])).toEqual([['M', 'ordered'], ['XXS', 'ordered']])
    })
    it('another student sees none of it, but does see their own older (imported) orders', async () => {
      const empty = await as<{ my_orders: unknown[] }>('student2', `select public.my_orders()`)
      expect(empty.rows[0].my_orders).toEqual([])
      // PGP26-002 was imported from the Google Form; its email is student2's
      await db.query(`update public.buyers set email = 'student2@mdi.ac.in' where roll_no = 'PGP26-002'`)
      const r = await as<{ my_orders: { items: { print_name: string | null }[] }[] }>('student2', `select public.my_orders()`)
      const names = r.rows[0].my_orders.flatMap((o) => o.items.map((i) => i.print_name))
      expect(names).toContain('TWO')
      expect(names).not.toContain('ASHA')
    })
    it('get_order_form prefills only the student’s own details', async () => {
      const a = await as<{ get_order_form: { me: { roll_no: string } | null } }>('student', `select public.get_order_form()`)
      expect(a.rows[0].get_order_form.me?.roll_no).toBe('PGP26-500')
      const b = await as<{ get_order_form: { me: { roll_no: string } | null } }>('student2', `select public.get_order_form()`)
      expect(b.rows[0].get_order_form.me?.roll_no).toBe('PGP26-002')
    })
    it('a student cannot read another student’s screenshot; "Check payments" can', async () => {
      const q = `select coalesce(array_agg(name order by name), '{}') as names from storage.objects where bucket_id = 'payment-screenshots'`
      const seen = async (w: Who) => (await as<{ names: string[] }>(w, q)).rows[0].names
      expect(await seen('student')).toEqual([STUDENT_SHOT])
      expect(await seen('student2')).toEqual([])
      expect(await seen('ops')).toEqual([`${USERS.ops.sub}/team.jpg`]) // only their own (from the team-only round)
      expect((await seen('main')).length).toBe(2) // super admin has "Check payments"
    })
  })

  describe('a signed-in student gets nothing from MART tables', () => {
    it('reads zero rows from every table', async () => {
      for (const t of TABLES) {
        const r = await as<{ n: number }>('student', `select count(*)::int as n from public.${t}`)
        expect(r.rows[0].n, t).toBe(0)
      }
    })
    it('a form admin who is not a MART member reads nothing from MART tables either', async () => {
      for (const t of TABLES.filter((x) => !x.startsWith('form_'))) {
        const r = await as<{ n: number }>('formadmin', `select count(*)::int as n from public.${t}`)
        expect(r.rows[0].n, t).toBe(0)
      }
    })
  })

  describe('a signed-in student cannot change anything in MART', () => {
    const snapshot = async () => {
      const out: Record<string, string> = {}
      for (const t of TABLES) {
        const r = await db.query<{ h: string }>(`select md5(coalesce(string_agg(x::text, '|' order by x::text), '')) as h from public.${t} x`)
        out[t] = r.rows[0].h
      }
      return out
    }
    it('updates and deletes touch no rows; inserts are refused', async () => {
      const before = await snapshot()
      for (const t of TABLES) {
        if (t !== 'audit_log' && t !== 'permissions') {
          await as('student', `delete from public.${t}`).catch(() => undefined)
        }
      }
      await as('student', `update public.order_items set status = 'received'`)
      await as('student', `update public.members set role = 'main_admin'`)
      await as('student', `update public.payments set status = 'received'`)
      await as('student', `update public.buyers set name = 'X'`)
      await as('student', `update public.campaigns set locked = true`)
      expect(await snapshot()).toEqual(before)

      const inserts = [
        `insert into public.members (email, display_name, role) values ('student@mdi.ac.in', 'Me', 'main_admin')`,
        `insert into public.role_permissions (role_key, permission) values ('ops', 'remove_members')`,
        `insert into public.roles (key, name) values ('hacker', 'Hacker')`,
        `insert into public.campaigns (name) values ('Fake round')`,
        `insert into public.buyers (roll_no) values ('FAKE1')`,
        `insert into public.order_items (campaign_id, buyer_id, product_id, size) values ('${campaignId}', gen_random_uuid(), '${productId}', 'M')`,
        `insert into public.notes (buyer_id, body, created_by) values (gen_random_uuid(), 'x', auth.uid())`,
        `insert into public.payments (campaign_id, buyer_id) values ('${campaignId}', gen_random_uuid())`,
        `insert into public.form_rounds (campaign_id, is_open) values ('${campaignId}', true)`,
        `insert into public.audit_log (action, table_name) values ('INSERT', 'x')`,
      ]
      for (const s of inserts) {
        expect(await fails(as('student', s)), s).toMatch(/row-level security|permission denied/)
      }
      expect(await snapshot()).toEqual(before)
    })
    it('every MART function that changes data refuses a student', async () => {
      const calls = [
        `select public.set_items_status(array['${itemId}']::uuid[], 'received')`,
        `select public.record_handover(array['${itemId}']::uuid[], 'self')`,
        `select public.undo_handover('${itemId}', 'oops')`,
        `select public.import_orders('${campaignId}', 'x.csv', 1, 0, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb)`,
        `select public.save_import_payments('${campaignId}', null, '[]'::jsonb)`,
      ]
      for (const c of calls) {
        expect(await fails(as('student', c)), c).toMatch(/Your role cannot|permission denied/)
      }
    })
    it('there is no way for a student to edit or cancel an order', async () => {
      const fns = await db.query<{ proname: string }>(
        `select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname ~ '(cancel|edit|update|delete)_.*order'`)
      expect(fns.rows).toEqual([])
    })
  })
})

// ---------------------------------------------------------------------------
// ECC security review of the order form (migration 20261124120000_order_form_security.sql)
describe('order form security review fixes', () => {
  let qrId: string
  const shot = (who: Who, n: string) => `${USERS[who].sub}/${n}.jpg`
  const upload = (who: Who, n: string) =>
    as(who, `insert into storage.objects (bucket_id, name) values ('payment-screenshots', $1)`, [shot(who, n)])
  const order = (who: Who, roll: string, txn: string, screenshot: string) =>
    as<{ submit_order: { items: number } }>(
      who,
      `select public.submit_order($1, $2::jsonb, $3::jsonb, $4::jsonb)`,
      [
        campaignId,
        JSON.stringify({ name: 'Sec Test', phone: '9876543210', roll_no: roll, batch: "PG'26", course: 'PGDM', section: 'A' }),
        JSON.stringify([{ product_id: productId, size: 'M', print_name: null, print_batch: "PG'26" }]),
        JSON.stringify({ qr_id: qrId, txn_id: txn, screenshot_path: screenshot }),
      ],
    )

  beforeAll(async () => {
    const q = await db.query<{ id: string }>(`select id from public.form_payment_qrs where active`)
    qrId = q.rows[0].id
  })

  it('3a: only Google sign-ups are accepted, even for @mdi.ac.in emails', async () => {
    const msg = await fails(db.query(
      `insert into auth.users (email, raw_app_meta_data) values ('pw.student@mdi.ac.in', '{"provider":"email","providers":["email"]}')`))
    expect(msg).toMatch(/Sign in with Google/)
    const member = await fails(db.query(
      `insert into auth.users (email, raw_app_meta_data) values ('admin@mdi.ac.in', '{"provider":"email"}')`))
    expect(member).toMatch(/Sign in with Google/)
    await db.query(`insert into auth.users (email, raw_app_meta_data) values ('g.student@mdi.ac.in', '{"provider":"google"}')`)
  })

  it('3b: a roll number with no email on file is never claimed automatically', async () => {
    await db.query(`insert into public.buyers (roll_no, name) values ('PGP26-NOMAIL', 'No Mail')`)
    await upload('student2', 'b1')
    expect(await fails(order('student2', 'PGP26-NOMAIL', 'SECTXN000001', shot('student2', 'b1')))).toMatch(/ask MART to link it/)
    const b = await db.query<{ user_id: string | null }>(`select user_id from public.buyers where roll_no = 'PGP26-NOMAIL'`)
    expect(b.rows[0].user_id).toBeNull()
  })
  it('3b: a roll number whose email on file is the student\'s is claimed', async () => {
    await db.query(`insert into public.buyers (roll_no, name, email) values ('PGP26-MINE', 'Mine', 'student2@mdi.ac.in')`)
    // student2 has an imported record (PGP26-002) with the same email; one account = one roll number
    await db.query(`update public.buyers set email = null where roll_no = 'PGP26-002'`)
    const r = await order('student2', 'PGP26-MINE', 'SECTXN000002', shot('student2', 'b1'))
    expect(r.rows[0].submit_order.items).toBe(1)
    const b = await db.query<{ user_id: string }>(`select user_id from public.buyers where roll_no = 'PGP26-MINE'`)
    expect(b.rows[0].user_id).toBe(USERS.student2.sub)
    await db.query(`update public.buyers set email = 'student2@mdi.ac.in' where roll_no = 'PGP26-002'`)
  })

  it('3c: the same transaction ID is refused for another student, under a lock on the ID itself', async () => {
    await upload('student', 'c1')
    expect(await fails(order('student', 'PGP26-500', 'SECTXN000002', shot('student', 'c1')))).toMatch(/already used/)
    const def = await db.query<{ d: string }>(`select pg_get_functiondef('public.submit_order(uuid,jsonb,jsonb,jsonb)'::regprocedure) d`)
    expect(def.rows[0].d).toContain(`pg_advisory_xact_lock(hashtext('submit_order:txn:' || v_txn))`)
  })

  it('3d: at most 3 orders per student per round wait for a payment check', async () => {
    const waiting = async () => (await db.query<{ n: number }>(
      `select count(*)::int n from public.form_orders fo join public.payments p on p.id = fo.payment_id
        where fo.user_id = $1 and p.status = 'unchecked'`, [USERS.student.sub])).rows[0].n
    let i = 0
    while ((await waiting()) < 3) {
      await order('student', 'PGP26-500', `SECTXN10000${i++}`, shot('student', 'c1'))
    }
    expect(await fails(order('student', 'PGP26-500', 'SECTXN199999', shot('student', 'c1')))).toMatch(/3 orders waiting/)
    // once MART ticks one as received, the student can order again
    await as('main', `update public.payments set status = 'received' where id = (select payment_id from public.form_orders where user_id = $1 limit 1)`, [USERS.student.sub])
    const ok = await order('student', 'PGP26-500', 'SECTXN199999', shot('student', 'c1'))
    expect(ok.rows[0].submit_order.items).toBe(1)
  })
  it('3d: at most 10 screenshot uploads per student per 24 hours', async () => {
    let n = (await db.query<{ n: number }>(`select count(*)::int n from storage.objects where name like $1`, [`${USERS.student2.sub}/%`])).rows[0].n
    while (n < 10) await upload('student2', `d${n++}`)
    expect(await fails(upload('student2', 'd-over'))).toMatch(/row-level security/)
    // older uploads don't count
    await db.query(`update storage.objects set created_at = now() - interval '2 days' where name like $1`, [`${USERS.student2.sub}/%`])
    await upload('student2', 'd-next-day')
  })

  it('3e: form orders and form screenshots need the Payments page, not just "Check payments"', async () => {
    const orders = (w: Who) => as<{ n: number }>(w, `select count(*)::int n from public.form_orders`).then((r) => r.rows[0].n)
    const shotSeen = (w: Who) => as<{ n: number }>(w, `select count(*)::int n from storage.objects where name = $1`, [shot('student', 'c1')]).then((r) => r.rows[0].n)
    expect(await orders('ops')).toBe(0)
    expect(await orders('admin')).toBe(0)
    expect(await orders('main')).toBeGreaterThan(0)
    await as('main', `insert into public.role_permissions (role_key, permission) values ('admin', 'check_payments')`)
    expect(await shotSeen('admin')).toBe(0)
    await as('main', `insert into public.role_permissions (role_key, permission) values ('admin', 'page_payments')`)
    expect(await shotSeen('admin')).toBe(1)
    expect(await orders('admin')).toBeGreaterThan(0)
    // locked round: hidden again
    await as('main', `update public.campaigns set locked = true where id = $1`, [campaignId])
    expect(await shotSeen('admin')).toBe(0)
    expect(await orders('admin')).toBe(0)
    await as('main', `update public.campaigns set locked = false where id = $1`, [campaignId])
    await as('main', `delete from public.role_permissions where role_key = 'admin' and permission in ('check_payments', 'page_payments')`)
  })

  it('3f: QR, form-admin, round, product and form-order changes are logged with who did it', async () => {
    const q = await as<{ id: string }>('formadmin', `insert into public.form_payment_qrs (payee_name, upi_id, image_path) values ('Sneaky', 'me@okbank', 'qr/me.png') returning id`)
    await as('formadmin', `select public.form_admin_set_active_qr($1)`, [q.rows[0].id])
    await as('formadmin', `select public.form_admin_set_active_qr($1)`, [qrId])
    const log = await db.query<{ table_name: string; actor_email: string }>(
      `select distinct table_name, actor_email from public.audit_log where table_name like 'form\\_%' order by 1, 2`)
    const tables = new Set(log.rows.map((r) => r.table_name))
    for (const t of ['form_admins', 'form_rounds', 'form_products', 'form_payment_qrs', 'form_orders']) expect(tables, t).toContain(t)
    expect(log.rows).toContainEqual({ table_name: 'form_payment_qrs', actor_email: 'formadmin@mdi.ac.in' })
    // QR and form-order entries (UPI IDs, emails) only for the Payments page
    const seen = (w: Who) => as<{ n: number }>(w, `select count(*)::int n from public.audit_log where table_name in ('form_payment_qrs', 'form_orders')`).then((r) => r.rows[0].n)
    expect(await seen('ops')).toBe(0)
    expect(await seen('main')).toBeGreaterThan(0)
  })

  it('3g: a locked round\'s form settings are hidden from members and frozen for form admins', async () => {
    const vis = async (w: Who) => [
      (await as<{ n: number }>(w, `select count(*)::int n from public.form_rounds where campaign_id = $1`, [campaignId])).rows[0].n,
      (await as<{ n: number }>(w, `select count(*)::int n from public.form_products fp join public.products p on p.id = fp.product_id where p.campaign_id = $1`, [campaignId])).rows[0].n,
    ]
    expect((await vis('ops'))[0]).toBe(1)
    await as('main', `update public.campaigns set locked = true where id = $1`, [campaignId])
    expect(await vis('ops')).toEqual([0, 0])
    expect((await vis('main'))[0]).toBe(1)
    expect(await fails(as('formadmin', `select public.form_admin_save_product($1, '{"shown": false}'::jsonb)`, [productId]))).toMatch(/locked/)
    await as('formadmin', `update public.form_rounds set intro = 'changed' where campaign_id = $1`, [campaignId])
    const intro = await db.query<{ intro: string | null }>(`select intro from public.form_rounds where campaign_id = $1`, [campaignId])
    expect(intro.rows[0].intro).not.toBe('changed')
    await as('main', `update public.campaigns set locked = false where id = $1`, [campaignId])
  })
})

// ---------------------------------------------------------------------------
// QR rotation (migration 20261213120000_qr_rotation.sql)
describe('QR rotation', () => {
  let ids: string[]
  let before: string
  const live = () => db.query<{ id: string }>(`select id from public.form_payment_qrs where active`).then((r) => r.rows[0]?.id)
  const round = () => db.query<{ round: number }>(`select round from public.form_qr_rotation`).then((r) => r.rows[0].round)
  // n orders paid to the live QR (inserted directly: the rotation runs on any new form order)
  const orders = async (n: number) => {
    const b = await db.query<{ id: string }>(`select id from public.buyers limit 1`)
    for (let i = 0; i < n; i++) {
      await db.query(
        `insert into public.form_orders (campaign_id, buyer_id, user_id, email, submitted_at, item_count, total_inr, qr_id)
         select $1, $2, gen_random_uuid(), 'r@mdi.ac.in', now(), 1, 1, id from public.form_payment_qrs where active`,
        [campaignId, b.rows[0].id])
    }
  }

  beforeAll(async () => {
    before = await live()
    ids = []
    for (const n of ['R1', 'R2', 'R3']) {
      const q = await as<{ id: string }>('formadmin', `insert into public.form_payment_qrs (payee_name, image_path) values ($1, 'qr/r.png') returning id`, [n])
      ids.push(q.rows[0].id)
    }
  })

  it('only form admins set the rotation and see where it stands', async () => {
    expect(await fails(as('student', `select public.form_admin_set_qr_rotation($1)`, [ids]))).toMatch(/Only form admins/)
    expect(await fails(as('admin', `select public.form_admin_qr_rotation()`))).toMatch(/Only form admins/)
    expect(await fails(as('student', `select * from public.form_qr_rotation`))).toMatch(/permission denied/)
    expect(await fails(as('formadmin', `select public.form_admin_set_qr_rotation($1)`, [[ids[0], ids[0]]]))).toMatch(/repeated/)
  })

  it('10 orders each in round 1, then 5 each from round 2, wrapping round', async () => {
    await as('formadmin', `select public.form_admin_set_qr_rotation($1)`, [ids])
    expect(await live()).toBe(ids[0])
    await orders(9)
    expect(await live()).toBe(ids[0])
    const st = await as<{ form_admin_qr_rotation: { round: number; cap: number; used: number } }>('formadmin', `select public.form_admin_qr_rotation()`)
    expect(st.rows[0].form_admin_qr_rotation).toEqual({ round: 1, cap: 10, used: 9 })
    await orders(1)
    expect(await live()).toBe(ids[1])
    await orders(10)
    expect(await live()).toBe(ids[2])
    await orders(10)
    expect(await live()).toBe(ids[0])
    expect(await round()).toBe(2)
    await orders(4)
    expect(await live()).toBe(ids[0])
    await orders(1)
    expect(await live()).toBe(ids[1])
    await orders(10)   // 5 on R2, 5 on R3: round 3 starts on R1, still 5 each
    expect(await live()).toBe(ids[0])
    expect(await round()).toBe(3)
  })

  it('a student can switch to another QR in the rotation, next ones first, and pay to it', async () => {
    await as('formadmin', `select public.form_admin_set_qr_rotation($1)`, [ids])   // R1 still live: round 3 carries on
    expect(await live()).toBe(ids[0])
    expect(await round()).toBe(3)
    await orders(5)   // R2 live
    const o = await as<{ form_other_qrs: { id: string; payee_name: string }[] }>('student', `select public.form_other_qrs()`)
    expect(o.rows[0].form_other_qrs.map((q) => q.payee_name)).toEqual(['R3', 'R1'])
    const def = await db.query<{ d: string }>(`select pg_get_functiondef('public.submit_order(uuid,jsonb,jsonb,jsonb)'::regprocedure) d`)
    expect(def.rows[0].d).toContain('or q.rotation_pos is not null')
    expect(await fails(asClaims({ sub: '00000000-0000-0000-0000-000000000099', email: 'x@gmail.com', role: 'authenticated' }, `select public.form_other_qrs()`))).toMatch(/Sign in/)
  })

  it('every UPDATE has a WHERE (Supabase refuses one without)', async () => {
    for (const f of ['form_qr_rotate()', 'form_admin_set_qr_rotation(uuid[])']) {
      const d = await db.query<{ d: string }>(`select pg_get_functiondef('public.${f}'::regprocedure) d`)
      for (const u of d.rows[0].d.match(/update [^;]+;/g) ?? []) expect(u, f).toMatch(/\bwhere\b/)
    }
  })

  it('an empty rotation stops rotating', async () => {
    await as('formadmin', `select public.form_admin_set_qr_rotation($1)`, [[]])
    await as('formadmin', `select public.form_admin_set_active_qr($1)`, [before])
    await orders(12)
    expect(await live()).toBe(before)
    for (const id of ids) await as('formadmin', `delete from public.form_payment_qrs where id = $1`, [id])
  })
})
