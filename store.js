"use strict";

/**
 * Conversation store for Mia.
 *
 * Backends:
 *   - Postgres  (when DATABASE_URL is set) — persists across restarts/instances.
 *   - In-memory (default fallback)         — zero config, lost on restart.
 *
 * Interface (all async):
 *   getHistory(sessionId) -> [{ role, content }]   (chronological, last MAX_TURNS)
 *   append(sessionId, messages)                     (messages: [{ role, content }])
 *   close()
 *   .kind                                           ("postgres" | "memory")
 *
 * Session ids come from anonymous clients, so every backend keeps at most
 * MAX_RETAINED_SESSIONS sessions (least recently active ones are evicted
 * whole), MAX_TURNS messages per session and MAX_MESSAGE_CHARS per message.
 */

const MAX_TURNS = 20; // messages (user + assistant) kept per session
const MAX_RETAINED_SESSIONS = 256;
const MAX_SESSION_ID_CHARS = 128;
const MAX_MESSAGE_CHARS = 4000;

function checkSessionId(sessionId) {
  if (typeof sessionId !== "string" || !sessionId || sessionId.length > MAX_SESSION_ID_CHARS) {
    throw new TypeError("Invalid session id");
  }
}

function normalizeMessages(messages) {
  return messages.map((m) => ({
    role: String(m.role),
    content: String(m.content).slice(0, MAX_MESSAGE_CHARS),
  }));
}

function createMemoryStore() {
  // Insertion order is recency order: append re-inserts the session at the end.
  const map = new Map(); // sessionId -> [{ role, content }]
  return {
    kind: "memory",
    async getHistory(sessionId) {
      checkSessionId(sessionId);
      const h = map.get(sessionId);
      return h ? h.slice() : [];
    },
    async append(sessionId, messages) {
      checkSessionId(sessionId);
      const next = (map.get(sessionId) || []).concat(normalizeMessages(messages));
      if (next.length > MAX_TURNS) next.splice(0, next.length - MAX_TURNS);
      map.delete(sessionId);
      map.set(sessionId, next);
      while (map.size > MAX_RETAINED_SESSIONS) {
        map.delete(map.keys().next().value);
      }
    },
    async close() {},
  };
}

function createPostgresStore(databaseUrl) {
  const { Pool } = require("pg");

  const useSsl =
    /sslmode=require/.test(databaseUrl) || process.env.PGSSL === "true";
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: useSsl ? { rejectUnauthorized: false } : undefined,
  });

  const ready = (async () => {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS mia_messages (
        id         BIGSERIAL PRIMARY KEY,
        session_id TEXT NOT NULL,
        role       TEXT NOT NULL,
        content    TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await pool.query(`
      CREATE INDEX IF NOT EXISTS mia_messages_session_idx
      ON mia_messages (session_id, id)
    `);
  })();
  // Avoid an unhandled rejection at startup if the DB is unreachable; the same
  // error re-surfaces (and is caught by callers) when getHistory/append await it.
  ready.catch((err) => console.error("Postgres init error:", err.message));

  return {
    kind: "postgres",
    async getHistory(sessionId) {
      checkSessionId(sessionId);
      await ready;
      const { rows } = await pool.query(
        `SELECT role, content FROM mia_messages
         WHERE session_id = $1
         ORDER BY id DESC
         LIMIT $2`,
        [sessionId, MAX_TURNS]
      );
      return rows.reverse(); // chronological
    },
    async append(sessionId, messages) {
      checkSessionId(sessionId);
      await ready;
      for (const m of normalizeMessages(messages)) {
        await pool.query(
          `INSERT INTO mia_messages (session_id, role, content) VALUES ($1, $2, $3)`,
          [sessionId, m.role, m.content]
        );
      }
      // Trimming runs after every insert and only ever deletes, so concurrent
      // appends (from this process or other instances) cannot leave the table
      // above the ceilings once they have finished.
      await pool.query(
        `DELETE FROM mia_messages
         WHERE session_id = $1
           AND id NOT IN (
             SELECT id FROM mia_messages
             WHERE session_id = $1
             ORDER BY id DESC
             LIMIT $2
           )`,
        [sessionId, MAX_TURNS]
      );
      await pool.query(
        `DELETE FROM mia_messages
         WHERE session_id NOT IN (
           SELECT session_id FROM mia_messages
           GROUP BY session_id
           ORDER BY MAX(id) DESC
           LIMIT $1
         )`,
        [MAX_RETAINED_SESSIONS]
      );
    },
    async close() {
      await pool.end();
    },
  };
}

function createStore() {
  const url = process.env.DATABASE_URL;
  if (url) {
    try {
      return createPostgresStore(url);
    } catch (err) {
      console.error("Postgres store init failed, falling back to memory:", err.message);
    }
  }
  return createMemoryStore();
}

/**
 * A view of `store` that can only address keys starting with `namespace`.
 * Each channel gets its own view, so an id supplied through one channel can
 * never name a conversation that belongs to another.
 */
function scopedStore(store, namespace) {
  if (!/^[a-z]+:$/.test(namespace)) throw new Error(`invalid store namespace: ${namespace}`);
  const key = (sessionId) => {
    if (typeof sessionId !== "string" || !sessionId) throw new Error("sessionId must be a non-empty string");
    return namespace + sessionId;
  };
  return {
    kind: store.kind,
    getHistory: (sessionId) => store.getHistory(key(sessionId)),
    append: (sessionId, messages) => store.append(key(sessionId), messages),
    async close() {},
  };
}

module.exports = {
  createStore,
  scopedStore,
  MAX_TURNS,
  MAX_RETAINED_SESSIONS,
  MAX_SESSION_ID_CHARS,
  MAX_MESSAGE_CHARS,
};
