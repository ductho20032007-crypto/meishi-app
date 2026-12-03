import { describe, it, expect } from 'vitest'
import { normRepo, sameRepo } from '../../src/lib/repoName.js'

describe('repo name', () => {
  it('normalises case, spaces, URL prefix, .git and trailing slashes', () => {
    expect(normRepo(' Owner/Meishi-Data ')).toBe('owner/meishi-data')
    expect(normRepo('https://github.com/Owner/meishi-data.git')).toBe('owner/meishi-data')
    expect(normRepo('github.com/owner/meishi-data/')).toBe('owner/meishi-data')
    expect(normRepo('https://www.github.com/owner/meishi-data.git/')).toBe('owner/meishi-data')
    expect(normRepo(null)).toBe('')
  })
  it('same repo vs a different repo', () => {
    expect(sameRepo('owner/meishi-data', 'OWNER/Meishi-Data')).toBe(true)
    expect(sameRepo('owner/meishi-data', 'https://github.com/owner/meishi-data')).toBe(true)
    expect(sameRepo('owner/meishi-data', 'owner/meishi-data2')).toBe(false)
    expect(sameRepo('owner/meishi-data', 'other/meishi-data')).toBe(false)
  })
})
