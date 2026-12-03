// store.js — the talk server's own D1 database (named "talk", bound as DB).
// Milestone 1 needs only the request counter. The learning state comes in milestone 2.

let schemaReady = false;

export async function ensureSchema(db) {
  if (schemaReady) return;
  await db.prepare(
    'CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, until INTEGER NOT NULL)'
  ).run();
  schemaReady = true;
}

/** For tests: a fresh database needs the schema again. */
export function resetSchemaFlag() {
  schemaReady = false;
}

/** Adds one to a counter that lives until the given time, and returns the new count. */
export async function bump(db, key, until) {
  const row = await db.prepare(
    "INSERT INTO kv (k, v, until) VALUES (?, '1', ?) ON CONFLICT(k) DO UPDATE SET v = CAST(CAST(v AS INTEGER) + 1 AS TEXT) RETURNING v"
  ).bind(key, until).first();
  return Number(row.v);
}

/** Removes counters that have expired. */
export async function cleanup(db, now) {
  await db.prepare('DELETE FROM kv WHERE until < ?').bind(now).run();
}
