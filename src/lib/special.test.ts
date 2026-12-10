import { describe, expect, it } from 'vitest'
import { specialReasons } from './special'

const product = { sizes: ['S', 'M', 'L'] } as never
const item = (over: object = {}) => ({ size: 'M', print_name: 'ASHA', batch: "PG'26", product, ...over })
const ROUND = ["PG'24", "PG'25", "PG'26"]

describe('specialReasons', () => {
  it('a usual item is not special', () => {
    expect(specialReasons(item(), ROUND)).toEqual([])
  })
  it('custom size, no name, no batch and an alum batch', () => {
    expect(specialReasons(item({ size: 'Chest 40' }), ROUND)).toEqual(['custom_size'])
    expect(specialReasons(item({ print_name: null }), ROUND)).toEqual(['no_name'])
    expect(specialReasons(item({ batch: 'No batch' }), ROUND)).toEqual(['no_batch'])
    expect(specialReasons(item({ batch: "PG'15" }), ROUND)).toEqual(['own_batch'])
    expect(specialReasons(item({ size: 'Chest 40', print_name: null, batch: 'No batch' }), ROUND)).toEqual(['custom_size', 'no_name', 'no_batch'])
  })
  it('without the form round (imported orders), any batch is usual; a missing batch is not "No batch"', () => {
    expect(specialReasons(item({ batch: "PG'15" }), null)).toEqual([])
    expect(specialReasons(item({ batch: null }), ROUND)).toEqual([])
  })
})
