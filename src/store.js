import { DatabaseSync } from "node:sqlite";
import { mkdir, readFile, chmod } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";

export async function openStore(directory, initial) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const path = join(directory, "cloudtidy.sqlite");
  const db = new DatabaseSync(path);
  await chmod(path, 0o600);
  db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, body TEXT NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS proposals (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS settings (id TEXT PRIMARY KEY, body TEXT NOT NULL);`);
  db.exec("BEGIN IMMEDIATE");
  try {
    const lease = db.prepare("SELECT body FROM settings WHERE id='process-lease'").get();
    if (lease) {
      const owner = JSON.parse(lease.body);
      if (owner.host !== hostname() || !Number.isInteger(owner.pid) || owner.pid < 1) throw new Error("Database has an invalid or foreign-host lease; inspect it before starting.");
      let alive = true;
      try { process.kill(owner.pid, 0); } catch (error) { if (error.code === "ESRCH") alive = false; else throw error; }
      if (alive) throw new Error("CloudTidy database is already owned by a running process. Only one server may use this database.");
    }
    db.prepare("INSERT OR REPLACE INTO settings VALUES ('process-lease',?)").run(JSON.stringify({ pid: process.pid, host: hostname() }));
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); db.close(); throw error; }
  let state = db.prepare("SELECT body FROM state WHERE id=1").get();
  if (!state) {
    let migrated = initial;
    try { migrated = JSON.parse(await readFile(join(directory, "state.json"), "utf8")); }
    catch (error) { if (error.code !== "ENOENT") { db.close(); throw error; } }
    if (!migrated.report || !Array.isArray(migrated.report.resources) || !migrated.reviews
      || Array.isArray(migrated.reviews) || typeof migrated.reviews !== "object"
      || (migrated.history !== undefined && !Array.isArray(migrated.history))) {
      db.close(); throw new Error("Invalid legacy state; migration stopped without replacing state.json.");
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("INSERT INTO state VALUES (1,?)").run(JSON.stringify(migrated));
      for (const entry of [...(migrated.history || [])].reverse()) db.prepare("INSERT INTO audit(body) VALUES (?)").run(JSON.stringify(entry));
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); db.close(); throw error; }
    state = { body: JSON.stringify(migrated) };
  }
  const store = {
    state: () => JSON.parse(db.prepare("SELECT body FROM state WHERE id=1").get().body),
    commit(next, entry) {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("UPDATE state SET body=? WHERE id=1").run(JSON.stringify(next));
        if (entry) db.prepare("INSERT INTO audit(body) VALUES (?)").run(JSON.stringify(entry));
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
    },
    audit(entry) { db.prepare("INSERT INTO audit(body) VALUES (?)").run(JSON.stringify({ id: randomUUID(), timestamp: new Date().toISOString(), ...entry })); },
    history(limit = 50, before = Number.MAX_SAFE_INTEGER) {
      return db.prepare("SELECT seq,body FROM audit WHERE seq<? ORDER BY seq DESC LIMIT ?").all(before, limit)
        .map(row => ({ ...JSON.parse(row.body), sequence: row.seq }));
    },
    get(table, id) {
      if (!["jobs", "sessions", "proposals", "settings"].includes(table)) throw new Error("Invalid store table.");
      const row = db.prepare(`SELECT body FROM ${table} WHERE id=?`).get(id);
      return row ? JSON.parse(row.body) : null;
    },
    put(table, id, value, expires) {
      if (!["jobs", "sessions", "proposals", "settings"].includes(table)) throw new Error("Invalid store table.");
      if (table === "sessions") db.prepare("INSERT OR REPLACE INTO sessions VALUES (?,?,?)").run(id, JSON.stringify(value), expires);
      else db.prepare(`INSERT OR REPLACE INTO ${table}(id,body) VALUES (?,?)`).run(id, JSON.stringify(value));
    },
    removeSession(id) { db.prepare("DELETE FROM sessions WHERE id=?").run(id); },
    pruneSessions() { db.prepare("DELETE FROM sessions WHERE expires<?").run(Date.now()); },
    all(table) {
      if (!["jobs", "proposals"].includes(table)) throw new Error("Invalid store table.");
      return db.prepare(`SELECT body FROM ${table} ORDER BY rowid DESC`).all().map(row => JSON.parse(row.body));
    },
    async backup() {
      const name = `backup-${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${randomUUID()}.sqlite`;
      const destination = join(directory, name);
      db.prepare("VACUUM INTO ?").run(destination);
      const copy = new DatabaseSync(destination);
      try { copy.prepare("DELETE FROM settings WHERE id='process-lease'").run(); }
      finally { copy.close(); }
      await chmod(destination, 0o600);
      store.audit({ type: "backup", name, events: [], eventCount: 0, note: "Database snapshot created. Encrypt and copy it to your approved backup destination." });
      return { name };
    },
    close() { try { db.prepare("DELETE FROM settings WHERE id='process-lease'").run(); } finally { db.close(); } }
  };
  return store;
}
