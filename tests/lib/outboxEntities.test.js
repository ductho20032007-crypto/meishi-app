import { describe, it, expect } from 'vitest'
import { entityOf, countEntities } from '../../src/lib/outboxEntities.js'

describe('outbox entities', () => {
  it('maps paths to their card / company', () => {
    expect(entityOf('cards/20261202-abc.json')).toBe('card:20261202-abc')
    expect(entityOf('images/20261202-abc-front.jpg')).toBe('card:20261202-abc')
    expect(entityOf('images/20261202-abc-back.jpg')).toBe('card:20261202-abc')
    expect(entityOf('images/20261202-abc-prev-12.jpg')).toBe('card:20261202-abc')
    expect(entityOf('companies/c-xyz.json')).toBe('company:c-xyz')
    expect(entityOf('other/file.txt')).toBe('other/file.txt')
  })
  it('counts distinct entities, images grouped with their card', () => {
    const rows = ['cards/a.json', 'images/a-front.jpg', 'images/a-back.jpg', 'images/a-prev-1.jpg', 'images/b-front.jpg', 'companies/c1.json', 'companies/c1.json']
      .map(path => ({ path }))
    expect(countEntities(rows)).toBe(3)
    expect(countEntities(['cards/a.json', 'images/a-front.jpg'])).toBe(1)
    expect(countEntities([])).toBe(0)
    expect(countEntities(undefined)).toBe(0)
  })
})
