import { describe, expect, it } from 'vitest'
import { isOrderId, orderCode } from './format'

describe('isOrderId', () => {
  const id = '2a9d988f-1c2b-4d3e-8f00-123456789abc'
  it('matches the order ID the student sees, however it is typed', () => {
    expect(isOrderId(id, '2A9D988F')).toBe(true)
    expect(isOrderId(id, '#2a9d 988f')).toBe(true)
    expect(isOrderId(id, '2A9D98')).toBe(true)
  })
  it('shows the same code the order form does', () => {
    expect(orderCode(id)).toBe('2A9D988F')
  })
  it('ignores short or non-ID text and items without an order', () => {
    expect(isOrderId(id, '2A9D')).toBe(false)
    expect(isOrderId(id, '24PGBA-11')).toBe(false)
    expect(isOrderId(id, '3A9D988F')).toBe(false)
    expect(isOrderId(null, '2A9D988F')).toBe(false)
  })
})
