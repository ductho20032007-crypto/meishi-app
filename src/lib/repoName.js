// src/lib/repoName.js — compare data-repo names from setup links ("owner/name").
// GitHub repo names are case-insensitive; a URL form or a trailing ".git" / "/" names the same repo.
export function normRepo(s) {
  return String(s ?? '').trim()
    .replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, '')
    .replace(/^\/+/, '')
    .replace(/[/\s]+$/, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
    .toLowerCase()
}
export const sameRepo = (a, b) => normRepo(a) === normRepo(b)
