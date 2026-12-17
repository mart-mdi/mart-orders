import { describe, expect, it } from 'vitest'
import { shortName } from './ui'

describe('shortName', () => {
  it('keeps the style in brackets so zip and non-zip of one colour differ', () => {
    expect(shortName({ name: 'Black Winter Merch (Zip)', colour: 'Black' })).toBe('Black · Zip')
    expect(shortName({ name: 'Black Winter Merch', colour: 'Black' })).toBe('Black')
    expect(shortName({ name: 'Classic Navy', colour: 'Navy Blue' })).toBe('Navy Blue')
  })
})
