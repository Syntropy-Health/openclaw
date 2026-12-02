#!/usr/bin/env node
/**
 * Write the Google credentials file the Vertex provider reads, from a secret in the
 * environment.
 *
 * The `google-vertex` provider signs in with Application Default Credentials: a file whose
 * path is in GOOGLE_APPLICATION_CREDENTIALS. A Fly secret is an environment variable, not a
 * file, so this script decodes OPENCLAW_GCP_CREDENTIALS_B64 (the service-account JSON,
 * base64) into that path at boot, before the gateway starts.
 *
 * It always exits 0. A missing or unusable secret leaves no file, the gateway still boots,
 * and a turn on a Vertex model then fails with "no credentials" where an operator can read
 * it. Nothing from the secret is logged: not the key, not the project, not the account.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SECRET_KEY = "OPENCLAW_GCP_CREDENTIALS_B64";
const TARGET_KEY = "GOOGLE_APPLICATION_CREDENTIALS";

function log(msg) {
  process.stdout.write(`[write-gcp-credentials] ${msg}\n`);
}

/** The decoded secret, or null when it is not base64 of a JSON object with a `type`. */
function decodeCredentials(secret) {
  const compact = secret.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact)) {
    return null;
  }
  const text = Buffer.from(compact, "base64").toString("utf8");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  if (typeof parsed.type !== "string" || !parsed.type) {
    return null;
  }
  return text;
}

function main() {
  const secret = (process.env[SECRET_KEY] ?? "").trim();
  if (!secret) {
    log(`${SECRET_KEY} is not set; no credentials file is written`);
    return;
  }
  const target = (process.env[TARGET_KEY] ?? "").trim();
  if (!target) {
    log(`${TARGET_KEY} is not set; the credentials file is not written`);
    return;
  }
  if (!path.isAbsolute(target)) {
    log(`${TARGET_KEY} must be an absolute path; the credentials file is not written`);
    return;
  }
  const text = decodeCredentials(secret);
  if (text === null) {
    log(
      `${SECRET_KEY} is not base64 of a credentials JSON object; the credentials file is not written`,
    );
    return;
  }

  const dir = path.dirname(target);
  // Write beside the target, then rename: a reader never sees half a file, and a link at
  // the target is replaced, never written through.
  const tmp = path.join(
    dir,
    `.${path.basename(target)}.tmp-${crypto.randomBytes(6).toString("hex")}`,
  );
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    // The code only: an fs message holds the path, and nothing else is needed.
    const code = err && typeof err === "object" && "code" in err ? String(err.code) : "error";
    log(`could not write the credentials file (${code}); it is not written`);
    return;
  }
  log(`wrote the Google credentials file (${Buffer.byteLength(text)} bytes, mode 0600)`);
}

main();
