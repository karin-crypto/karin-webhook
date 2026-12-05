"use strict";

/**
 * Contact-form lead store.
 *
 * Leads live in memory (newest first, at most MAX_LEADS) and are mirrored to a
 * JSON file with asynchronous, coalesced, atomic writes, so a submission never
 * reads or parses the file on the request path and the file size is bounded.
 */

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const net = require("net");

const FIELDS = ["name", "phone", "email", "topic", "message"];
const MAX_FIELD_CHARS = 4000;
const MAX_LEADS = 50;
// Upper bound for a file this store could have written: JSON escapes a char to at most 6 bytes.
const MAX_FILE_BYTES = MAX_LEADS * (FIELDS.length * MAX_FIELD_CHARS * 6 + 1024);

/**
 * Returns { fields } with the known fields as strings, or { error } when a field
 * is not a scalar or is longer than MAX_FIELD_CHARS.
 */
function cleanInquiryFields(body) {
  const fields = {};
  for (const key of FIELDS) {
    const value = body ? body[key] : undefined;
    if (value === undefined || value === null) continue;
    if (!["string", "number", "boolean"].includes(typeof value)) return { error: "invalid" };
    const str = String(value);
    if (str.length > MAX_FIELD_CHARS) return { error: "too_long" };
    fields[key] = str;
  }
  return { fields };
}

function archive(file, reason) {
  const dest = `${file}.${reason}-${Date.now()}.bak`;
  try {
    fs.renameSync(file, dest);
    console.warn(`inquiries: moved ${path.basename(file)} to ${path.basename(dest)} (${reason})`);
  } catch (err) {
    console.error(`inquiries: could not archive ${file}:`, err.message);
  }
}

function loadExisting(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    if (err.code !== "ENOENT") console.error("inquiries: cannot stat store:", err.message);
    return [];
  }
  if (stat.size > MAX_FILE_BYTES) {
    archive(file, "oversized");
    return [];
  }
  let list;
  try {
    list = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    list = null;
  }
  if (!Array.isArray(list)) {
    archive(file, "unreadable");
    return [];
  }
  if (list.length > MAX_LEADS) {
    archive(file, "overflow");
    const kept = list.slice(0, MAX_LEADS);
    try {
      fs.writeFileSync(file, JSON.stringify(kept, null, 2));
    } catch (err) {
      console.error("inquiries: cannot write trimmed store:", err.message);
    }
    return kept;
  }
  return list;
}

function createInquiryStore({ file }) {
  const dir = path.dirname(file);
  const leads = loadExisting(file);
  let lastId = 0;
  let tmpSeq = 0;
  let writing = null;
  let pending = null;

  async function writeSnapshot() {
    const data = JSON.stringify(leads, null, 2);
    await fsp.mkdir(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`;
    try {
      await fsp.writeFile(tmp, data);
      await fsp.rename(tmp, file);
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  function startWrite() {
    writing = writeSnapshot().finally(() => {
      writing = null;
    });
    return writing;
  }

  // Resolves once a snapshot taken after the caller's change is on disk.
  function persist() {
    if (pending) return pending;
    if (!writing) return startWrite();
    pending = writing
      .catch(() => {})
      .then(() => {
        pending = null;
        return startWrite();
      });
    return pending;
  }

  return {
    add(fields) {
      lastId = Math.max(Date.now(), lastId + 1);
      leads.unshift({ ...fields, id: lastId, date: new Date().toISOString() });
      if (leads.length > MAX_LEADS) leads.length = MAX_LEADS;
      return persist();
    },
    list() {
      return leads.slice();
    },
  };
}

function expandIPv6(addr) {
  const [head, tail] = addr.split("::");
  const h = head ? head.split(":") : [];
  const t = tail === undefined ? [] : tail ? tail.split(":") : [];
  if (tail === undefined) return h;
  return [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
}

/** Rate-limit key for a peer address; IPv6 peers are grouped by their /64. */
function clientKey(addr) {
  let a = String(addr || "").split("%")[0];
  if (a.toLowerCase().startsWith("::ffff:") && net.isIPv4(a.slice(7))) a = a.slice(7);
  if (!net.isIPv6(a)) return a;
  const prefix = expandIPv6(a.toLowerCase())
    .slice(0, 4)
    .map((g) => parseInt(g, 16).toString(16));
  return `${prefix.join(":")}::/64`;
}

function createRateLimiter({ limit, windowMs }) {
  const hits = new Map(); // key -> [timestamps]
  return {
    take(key, now = Date.now()) {
      const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
      if (recent.length >= limit) {
        hits.set(key, recent);
        return false;
      }
      recent.push(now);
      hits.set(key, recent);
      return true;
    },
    sweep(now = Date.now()) {
      for (const [key, ts] of hits) {
        if (!ts.length || now - ts[ts.length - 1] >= windowMs) hits.delete(key);
      }
    },
  };
}

module.exports = {
  createInquiryStore,
  cleanInquiryFields,
  createRateLimiter,
  clientKey,
  MAX_FIELD_CHARS,
  MAX_LEADS,
};
