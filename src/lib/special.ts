import type { ItemView } from './types'

/**
 * "Special cases" on the Receive page: items to look at one by one when the vendor's box comes,
 * because they don't follow the usual print.
 */
export type SpecialReason = 'custom_size' | 'no_name' | 'no_batch' | 'own_batch'

export const SPECIAL_LABEL: Record<SpecialReason, string> = {
  custom_size: 'Custom size',
  no_name: 'No name',
  no_batch: 'No batch',
  own_batch: 'Own batch',
}

/** Saved by the order form when the student picks "No batch". */
export const NO_BATCH = 'No batch'

/**
 * Why an item is a special case (empty = it isn't). `roundBatches` is the order form's batch list for
 * the round; a batch outside it is an alum's own (e.g. PG'15). Without a form round, any batch is usual.
 */
export function specialReasons(i: Pick<ItemView, 'size' | 'print_name' | 'batch' | 'product'>, roundBatches: string[] | null): SpecialReason[] {
  const r: SpecialReason[] = []
  if (!i.product.sizes.includes(i.size)) r.push('custom_size')
  if (!i.print_name) r.push('no_name')
  if (i.batch === NO_BATCH) r.push('no_batch')
  else if (i.batch && roundBatches?.length && !roundBatches.includes(i.batch)) r.push('own_batch')
  return r
}
