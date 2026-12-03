// src/services/exportData.js — CSV / vCard backup of every card on this device (Settings, and Setup before a repo switch).
import { db } from './db.js'
import { toCsv } from '../lib/csv.js'
import { toVCards } from '../lib/vcard.js'

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const a = document.createElement('a')
  a.href = url; a.download = name; a.rel = 'noopener'
  document.body.appendChild(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

// kind 'csv' | 'vcard'. Returns false when there is no card to export.
export async function exportAll(kind) {
  const [cards, companies] = await Promise.all([db.cards.toArray(), db.companies.toArray()])
  if (!cards.length) return false
  const names = new Map(companies.map(c => [c.id, c.name]))
  const nameOf = c => names.get(c.companyId) || c.companyRaw || ''
  cards.sort((a, b) => String(b.createdAt || b.updatedAt || '').localeCompare(String(a.createdAt || a.updatedAt || '')))
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  if (kind === 'csv') download(`meishi-${stamp}.csv`, toCsv(cards, nameOf), 'text/csv;charset=utf-8')
  else download(`meishi-${stamp}.vcf`, toVCards(cards, nameOf), 'text/vcard;charset=utf-8')
  return true
}
