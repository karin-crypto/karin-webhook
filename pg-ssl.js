"use strict";

/**
 * TLS options shared by every Postgres pool that opens DATABASE_URL.
 *
 * SSL is on when the URL says sslmode=require or PGSSL=true. The server
 * certificate is always verified against Node's trusted roots, plus an
 * optional pinned CA for managed Postgres that uses a private CA:
 *   - DATABASE_CA_CERT  PEM text of the CA certificate
 *   - PGSSLROOTCERT     path to a PEM file with the CA certificate
 *
 * When the URL itself carries sslmode/sslrootcert, pg derives TLS settings
 * from the URL and ignores this object; put sslrootcert=<path> in the URL then.
 */

const fs = require("fs");

function pinnedCa(env) {
  const pem = env.DATABASE_CA_CERT;
  if (pem && pem.trim()) return pem.replace(/\\n/g, "\n");
  const file = env.PGSSLROOTCERT;
  if (file) return fs.readFileSync(file, "utf8");
  return undefined;
}

function pgSslOptions(databaseUrl, env = process.env) {
  const useSsl = /sslmode=require/.test(databaseUrl) || env.PGSSL === "true";
  if (!useSsl) return undefined;
  const ssl = { rejectUnauthorized: true };
  const ca = pinnedCa(env);
  if (ca) ssl.ca = ca;
  return ssl;
}

module.exports = { pgSslOptions };
