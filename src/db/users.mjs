/** User helpers. */

export async function ensureUser(db, user) {
  if (!db || !user?.email) return null;
  const email = String(user.email).trim().toLowerCase();
  if (!email) return null;
  await db
    .prepare(
      `INSERT INTO users (email, name, picture)
       VALUES (?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET
         name = excluded.name,
         picture = excluded.picture`
    )
    .bind(email, user.name || email, user.picture || null)
    .run();
  return { email, name: user.name || email, picture: user.picture || null };
}

export async function listUsers(db) {
  const result = await db.prepare("SELECT * FROM users ORDER BY created_at").all();
  return result.results || [];
}
