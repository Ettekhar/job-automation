/**
 * Minimal D1-compatible adapter over Node's built-in node:sqlite.
 *
 * Supports the subset used by this project:
 *   db.prepare(sql).bind(...params).first() / .all() / .run()
 *   db.batch([statements])
 *   db.exec(sql)
 */

import { DatabaseSync } from "node:sqlite";

class Statement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this.params = [];
  }

  bind(...params) {
    this.params = params;
    return this;
  }

  async first(column) {
    const row = this.db.prepare(this.sql).get(...this.params);
    if (!row) return null;
    const plain = { ...row };
    if (column) return plain[column] ?? null;
    return plain;
  }

  async all() {
    const rows = this.db.prepare(this.sql).all(...this.params);
    return {
      results: rows.map((row) => ({ ...row })),
      success: true,
      meta: {},
    };
  }

  async run() {
    const info = this.db.prepare(this.sql).run(...this.params);
    return {
      success: true,
      meta: {
        changes: Number(info.changes || 0),
        last_row_id: Number(info.lastInsertRowid || 0),
      },
    };
  }
}

export class SqliteD1 {
  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA foreign_keys = ON");
  }

  prepare(sql) {
    return new Statement(this.db, sql);
  }

  async batch(statements) {
    const results = [];
    this.db.exec("BEGIN");
    try {
      for (const statement of statements) {
        results.push(await statement.run());
      }
      this.db.exec("COMMIT");
      return results;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch (_) {}
      throw err;
    }
  }

  exec(sql) {
    this.db.exec(sql);
  }

  close() {
    this.db.close();
  }
}

/** In-memory R2 mock: put/get/delete with body + httpMetadata. */
export class MockR2 {
  constructor() {
    this.objects = new Map();
  }

  async put(key, body, options = {}) {
    let bytes;
    if (body instanceof ArrayBuffer) bytes = new Uint8Array(body);
    else if (ArrayBuffer.isView(body)) bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    else if (typeof body === "string") bytes = new TextEncoder().encode(body);
    else bytes = new Uint8Array(0);
    this.objects.set(key, {
      body: bytes,
      httpMetadata: options.httpMetadata || {},
    });
    return { key };
  }

  async get(key) {
    const item = this.objects.get(key);
    if (!item) return null;
    return {
      body: item.body,
      httpMetadata: item.httpMetadata,
      arrayBuffer: async () => item.body.buffer.slice(item.body.byteOffset, item.body.byteOffset + item.body.byteLength),
    };
  }

  async delete(key) {
    this.objects.delete(key);
  }
}

/** Create a fresh migrated database. */
export async function createTestDb(readFileSync, migrationPath) {
  const d1 = new SqliteD1();
  const sql = readFileSync(migrationPath, "utf8");
  d1.exec(sql);
  return d1;
}
