#!/usr/bin/env node
/**
 * Write the Google credentials file the Vertex provider reads, from a secret in the
 * environment.
 *
 * The `google-vertex` provider signs in with Application Default Credentials: a file whose
 * path is in GOOGLE_APPLICATION_CREDENTIALS. A Fly secret is an environment variable, not a
 * file, so this script decodes OPENCLAW_GCP_CREDENTIALS_B64 (the service-account JSON,
 * base64) into the path in OPENCLAW_GCP_CREDENTIALS_FILE at boot. The Fly command then
 * points GOOGLE_APPLICATION_CREDENTIALS at that file, only if the file exists.
 *
 * That variable is the default Google identity of the whole process, not of Vertex alone.
 * So nothing is written where one is already chosen (GOOGLE_APPLICATION_CREDENTIALS is
 * set), or where the token key is configured (OPENCLAW_TOKEN_KEK_NAME: its unwrap signs in
 * with the default identity, and a Vertex-only account would be refused). With no secret,
 * a machine starts exactly as it did before this script existed.
 *
 * It always exits 0. Whenever it does not write, it leaves no file (an older one is
 * removed), the gateway still boots, and a turn on a Vertex model then fails with "no
 * credentials" where an operator can read it. Nothing from the secret is logged: not the
 * key, not the project, not the account.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SECRET_KEY = "OPENCLAW_GCP_CREDENTIALS_B64";
const TARGET_KEY = "OPENCLAW_GCP_CREDENTIALS_FILE";
const DEFAULT_IDENTITY_KEY = "GOOGLE_APPLICATION_CREDENTIALS";
const TOKEN_KEY_NAME_KEY = "OPENCLAW_TOKEN_KEK_NAME";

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

/** Why no file may be written, or null when one may. */
function refusal(secret, target) {
  if (!secret) {
    return `${SECRET_KEY} is not set; no credentials file is written`;
  }
  if (!target) {
    return `${TARGET_KEY} is not set; the credentials file is not written`;
  }
  if (!path.isAbsolute(target)) {
    return `${TARGET_KEY} must be an absolute path; the credentials file is not written`;
  }
  if ((process.env[DEFAULT_IDENTITY_KEY] ?? "").trim()) {
    return `${DEFAULT_IDENTITY_KEY} is already set, so that identity is kept; the credentials file is not written`;
  }
  if ((process.env[TOKEN_KEY_NAME_KEY] ?? "").trim()) {
    return `${TOKEN_KEY_NAME_KEY} is set, so the default Google identity is left as it is; the credentials file is not written`;
  }
  return null;
}

/**
 * An older credentials file must not stay behind as the identity when this boot writes
 * none. Only a file that reads as a credentials file is removed: the path is configured,
 * and a path set by mistake to some other file must not cost that file.
 */
function removeOlderFile(target) {
  if (!target || !path.isAbsolute(target)) {
    return;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(target, "utf8"));
    if (parsed && typeof parsed === "object" && typeof parsed.type === "string") {
      fs.rmSync(target, { force: true });
    }
  } catch {
    // No file, not JSON, a directory, or no permission: nothing of ours to remove.
  }
}

function main() {
  const secret = (process.env[SECRET_KEY] ?? "").trim();
  const target = (process.env[TARGET_KEY] ?? "").trim();
  const why = refusal(secret, target);
  if (why !== null) {
    removeOlderFile(target);
    log(why);
    return;
  }
  const text = decodeCredentials(secret);
  if (text === null) {
    removeOlderFile(target);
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
    removeOlderFile(target);
    // The code only: an fs message holds the path, and nothing else is needed.
    const code = err && typeof err === "object" && "code" in err ? String(err.code) : "error";
    log(`could not write the credentials file (${code}); it is not written`);
    return;
  }
  log(`wrote the Google credentials file (${Buffer.byteLength(text)} bytes, mode 0600)`);
}

main();
