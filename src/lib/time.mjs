/** Time helpers. All timestamps are UTC ISO strings, comparable in SQLite. */

export function nowIso() {
  return new Date().toISOString();
}

export function addSeconds(seconds, from = Date.now()) {
  return new Date(from + seconds * 1000).toISOString();
}

export function isPast(iso, now = nowIso()) {
  return !iso || String(iso) <= String(now);
}
