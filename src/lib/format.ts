const dateTime = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'Asia/Kolkata',
})
const dateOnly = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' })

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  return dateTime.format(new Date(iso))
}

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—'
  return dateOnly.format(new Date(iso))
}

export function timeAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '—'
  const s = Math.round((now - new Date(iso).getTime()) / 1000)
  if (s < 45) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86400) return `${Math.round(s / 3600)} h ago`
  if (s < 7 * 86400) return `${Math.round(s / 86400)} d ago`
  return formatDate(iso)
}

/** The order ID the student sees on the order form: the first 8 hex digits, in capitals. */
export const orderCode = (orderId: string) => orderId.replace(/-/g, '').slice(0, 8).toUpperCase()

/** True if `needle` (as typed) is the start of this order-form order's ID, e.g. "2A9D988F" or "#2a9d 988f".
 *  Needs 6+ hex digits so short roll numbers or names don't match by accident. */
export function isOrderId(orderId: string | null | undefined, needle: string): boolean {
  const n = needle.replace(/[\s#-]/g, '').toLowerCase()
  return !!orderId && /^[0-9a-f]{6,32}$/.test(n) && orderId.replace(/-/g, '').startsWith(n)
}

export function inr(n: number): string {
  return `₹${n.toLocaleString('en-IN')}`
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  return ((parts[0]?.[0] ?? '?') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase()
}
