import { STATUS_LABEL, type AuditEntry, type Buyer, type ItemStatus, type Product } from './types'
import { roleName } from './permissions'

export interface DescribeCtx {
  productsById: Map<string, Product>
  buyersById: Map<string, Buyer>
  /** item id -> { product_id, size, buyer_id } for items whose own row isn't in the entry */
  itemLookup(itemId: string): { product_id: string; size: string; buyer_id: string } | undefined
}

export type Tone = 'green' | 'blue' | 'amber' | 'red' | ''

type Row = Record<string, unknown>

const str = (v: unknown) => (v === null || v === undefined || v === '' ? '—' : String(v))

function shirt(ctx: DescribeCtx, row: Row | null, itemId: string | null): string {
  const src = (row && row.product_id ? row : itemId ? ctx.itemLookup(itemId) : undefined) as Row | undefined
  if (!src) return 'a item'
  const p = ctx.productsById.get(String(src.product_id))
  const b = ctx.buyersById.get(String(src.buyer_id))
  return `${p?.colour ?? 'Item'} ${str(src.size)}${b ? ` (${b.roll_no})` : ''}`
}

export function describeEntry(e: AuditEntry, ctx: DescribeCtx): { text: string; tone: Tone } {
  const o = e.old_data ?? {}
  const n = e.new_data ?? {}
  const changed = e.changed ?? []

  switch (e.table_name) {
    case 'order_items': {
      const s = shirt(ctx, e.action === 'DELETE' ? o : n, e.item_id)
      if (e.action === 'INSERT') return { text: `added ${s}${n.import_id ? ' (import)' : ''}`, tone: '' }
      if (e.action === 'DELETE') return { text: `deleted ${s}`, tone: 'red' }
      if (changed.includes('status')) {
        const to = n.status as ItemStatus
        const tone: Tone = to === 'received' ? 'green' : to === 'handed_over' ? 'blue' : to === 'sent_to_vendor' ? 'amber' : ''
        return { text: `marked ${s} ${STATUS_LABEL[to]} (was ${STATUS_LABEL[o.status as ItemStatus]})`, tone }
      }
      const parts = changed.map((k) => `${k.replace(/_/g, ' ')} ${str(o[k])} → ${str(n[k])}`)
      return { text: `edited ${s}: ${parts.join(', ')}`, tone: 'amber' }
    }
    case 'handovers': {
      const s = shirt(ctx, null, e.item_id)
      if (e.action === 'INSERT') {
        const who = n.type === 'collected_by_other' ? `collected by ${str(n.collector_name)} (${str(n.collector_roll)})` : 'to the student'
        return { text: `handed over ${s} ${who}`, tone: 'blue' }
      }
      if (e.action === 'UPDATE' && n.undone_at) return { text: `undid the handover of ${s}: “${str(n.undo_reason)}”`, tone: 'red' }
      return { text: `changed a handover of ${s}`, tone: '' }
    }
    case 'notes': {
      const target = e.item_id ? shirt(ctx, null, e.item_id) : ctx.buyersById.get(String(n.buyer_id ?? o.buyer_id))?.roll_no ?? 'a student'
      if (e.action === 'INSERT') return { text: `added a ${n.is_flag ? 'flag' : 'note'} on ${target}: “${str(n.body)}”`, tone: n.is_flag ? 'amber' : '' }
      if (e.action === 'DELETE') return { text: `deleted a note on ${target}`, tone: 'red' }
      if (changed.includes('resolved')) return { text: `${n.resolved ? 'resolved' : 'reopened'} a flag on ${target}: “${str(n.body)}”`, tone: n.resolved ? 'green' : 'amber' }
      return { text: `edited a note on ${target}`, tone: '' }
    }
    case 'payments': {
      const roll = ctx.buyersById.get(String(n.buyer_id ?? o.buyer_id))?.roll_no ?? 'a student'
      const amt = n.amount_paid ?? o.amount_paid
      const what = `${roll}'s payment${amt != null ? ` of ₹${amt}` : ''}${(n.paid_to ?? o.paid_to) ? ` to ${str(n.paid_to ?? o.paid_to)}` : ''}`
      if (e.action === 'INSERT') return { text: `saved ${what}`, tone: '' }
      if (e.action === 'DELETE') return { text: `removed ${what}`, tone: 'red' }
      if (changed.includes('status')) {
        if (n.status === 'received') return { text: `marked ${what} as received`, tone: 'green' }
        if (n.status === 'problem') return { text: `flagged ${what} as a problem: “${str(n.note)}”`, tone: 'red' }
        return { text: `set ${what} back to “to check”`, tone: 'amber' }
      }
      return { text: `edited ${what} (${changed.join(', ')})`, tone: '' }
    }
    case 'buyers': {
      const roll = str(n.roll_no ?? o.roll_no)
      if (e.action === 'INSERT') return { text: `added student ${roll}`, tone: '' }
      if (e.action === 'DELETE') return { text: `deleted student ${roll}`, tone: 'red' }
      return { text: `updated student ${roll} (${changed.join(', ')})`, tone: '' }
    }
    case 'members': {
      const name = str(n.nickname ?? o.nickname ?? n.display_name ?? o.display_name)
      if (e.action === 'INSERT') return { text: `added ${name} to the team as ${roleName(String(n.role))}`, tone: 'green' }
      if (e.action === 'DELETE') return { text: `removed ${name} from the team`, tone: 'red' }
      if (changed.includes('role')) return { text: `changed ${name}'s role: ${roleName(String(o.role))} → ${roleName(String(n.role))}`, tone: 'amber' }
      if (changed.includes('active')) return { text: `${n.active ? 're-activated' : 'deactivated'} ${name}`, tone: n.active ? 'green' : 'red' }
      if (changed.length === 1 && changed[0] === 'user_id') return { text: `${name} signed in for the first time`, tone: '' }
      return { text: `updated team member ${name}`, tone: '' }
    }
    case 'products':
      return { text: `${e.action === 'INSERT' ? 'added' : e.action === 'DELETE' ? 'deleted' : 'edited'} product ${str(n.name ?? o.name)}`, tone: '' }
    case 'roles':
      return { text: `${e.action === 'INSERT' ? 'created' : e.action === 'DELETE' ? 'deleted' : 'edited'} the role ${str(n.name ?? o.name)}`, tone: 'amber' }
    case 'role_permissions': {
      const r = roleName(String(n.role_key ?? o.role_key))
      const p = String(n.permission ?? o.permission).replace(/_/g, ' ')
      return { text: `${e.action === 'DELETE' ? 'took away' : 'gave'} “${p}” ${e.action === 'DELETE' ? 'from' : 'to'} ${r}`, tone: 'amber' }
    }
    case 'campaigns':
      if (e.action === 'UPDATE' && changed.includes('locked')) return { text: `${n.locked ? 'locked' : 'unlocked'} sales round ${str(n.name)}`, tone: 'amber' }
      return { text: `${e.action === 'INSERT' ? 'created' : e.action === 'DELETE' ? 'deleted' : 'edited'} sales round ${str(n.name ?? o.name)}`, tone: '' }
    case 'imports':
      if (n.file_name === 'Manual entry') return { text: 'added an order by hand', tone: 'green' }
      return { text: `imported ${str(n.file_name)} (${str(n.responses)} responses)`, tone: 'green' }
    case 'spare_stock': {
      const p = ctx.productsById.get(String(n.product_id ?? o.product_id))
      return { text: `set spare ${p?.colour ?? ''} ${str(n.size ?? o.size)} to ${str(n.quantity)}`, tone: '' }
    }
    // order form (logged since 20261124120000_order_form_security.sql)
    case 'form_orders': {
      const roll = ctx.buyersById.get(String(n.buyer_id ?? o.buyer_id))?.roll_no ?? 'a student'
      if (e.action === 'INSERT') return { text: `placed an order on the form for ${roll} (${str(n.item_count)} items, ₹${str(n.total_inr)})`, tone: 'green' }
      return { text: `${e.action === 'DELETE' ? 'deleted' : 'changed'} a form order for ${roll}`, tone: e.action === 'DELETE' ? 'red' : '' }
    }
    case 'form_payment_qrs': {
      const who = str(n.payee_name ?? o.payee_name)
      if (e.action === 'INSERT') return { text: `added a payment QR for ${who}${n.upi_id ? ` (${str(n.upi_id)})` : ''}`, tone: 'amber' }
      if (e.action === 'DELETE') return { text: `removed ${who}'s payment QR`, tone: 'amber' }
      if (changed.includes('removed_at') && n.removed_at) return { text: `removed ${who}'s payment QR`, tone: 'amber' }
      if (changed.includes('active')) return { text: n.active ? `made ${who}'s payment QR live` : `took ${who}'s payment QR down`, tone: 'amber' }
      return { text: `edited ${who}'s payment QR (${changed.join(', ')})`, tone: 'amber' }
    }
    case 'form_settings':
      if (changed.includes('qr_random')) return { text: n.qr_random ? 'turned on shuffling payment QRs' : 'turned off shuffling payment QRs (QRs made live by hand)', tone: 'amber' }
      return { text: 'changed order form settings', tone: '' }
    case 'form_admins':
      return { text: `${e.action === 'DELETE' ? 'removed' : 'added'} form admin ${str(n.email ?? o.email)}`, tone: 'amber' }
    case 'form_rounds':
      if (e.action === 'UPDATE' && changed.includes('is_open')) return { text: n.is_open ? 'opened the order form' : 'closed the order form', tone: 'blue' }
      if (e.action === 'INSERT' && n.is_open) return { text: 'opened the order form', tone: 'blue' }
      return { text: `changed order form settings${changed.length ? ` (${changed.join(', ')})` : ''}`, tone: '' }
    case 'form_products': {
      const p = ctx.productsById.get(String(n.product_id ?? o.product_id))
      return { text: `changed how ${p?.name ?? 'a product'} shows on the order form`, tone: '' }
    }
    default:
      return { text: `${e.action.toLowerCase()} on ${e.table_name}`, tone: '' }
  }
}
