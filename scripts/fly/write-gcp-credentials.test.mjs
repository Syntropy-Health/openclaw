#!/usr/bin/env node
/**
 * Tests for write-gcp-credentials.mjs.
 *
 * Run with `node scripts/fly/write-gcp-credentials.test.mjs`. Exits 0 on success,
 * non-zero on failure. No vitest dep, like bootstrap-config.test.mjs: the script runs
 * inside the Docker image where vitest is not installed.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "write-gcp-credentials.mjs");

let pass = 0;
let fail = 0;

function assert(cond, msg) {
  if (cond) {
    pass += 1;
    process.stdout.write(`  ok  ${msg}\n`);
  } else {
    fail += 1;
    process.stdout.write(`  FAIL ${msg}\n`);
  }
}

// A stand-in with the shape of a service-account file. The marker must never be logged.
const MARKER = "MARKER-must-not-be-logged";
const ACCOUNT = JSON.stringify({
  type: "service_account",
  project_id: "example-project",
  private_key: `-----BEGIN PRIVATE KEY-----\n${MARKER}\n-----END PRIVATE KEY-----\n`,
  client_email: "gateway@example-project.iam.gserviceaccount.com",
});
const b64 = (text) => Buffer.from(text, "utf8").toString("base64");

function run(env) {
  const base = { PATH: process.env.PATH ?? "" };
  const result = spawnSync(process.execPath, [SCRIPT], {
    env: { ...base, ...env },
    encoding: "utf8",
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "write-gcp-credentials-"));
}

function test_writesTheFilePrivately() {
  const dir = tmpDir();
  const target = path.join(dir, "nested", "credentials.json");
  const { status, out } = run({
    OPENCLAW_GCP_CREDENTIALS_B64: b64(ACCOUNT),
    GOOGLE_APPLICATION_CREDENTIALS: target,
  });
  assert(status === 0, "valid secret: exit 0");
  assert(fs.existsSync(target), "valid secret: the file is written");
  assert(
    fs.readFileSync(target, "utf8") === ACCOUNT,
    "valid secret: the bytes are the decoded secret",
  );
  if (process.platform !== "win32") {
    assert((fs.statSync(target).mode & 0o777) === 0o600, "valid secret: the file is mode 0600");
    assert(
      (fs.statSync(path.dirname(target)).mode & 0o777) === 0o700,
      "valid secret: a directory it creates is mode 0700",
    );
  }
  assert(!out.includes(MARKER), "valid secret: the key is not logged");
  assert(
    !out.includes("example-project"),
    "valid secret: the project and the account are not logged",
  );
  assert(out.includes("wrote the Google credentials file"), "valid secret: the write is logged");
  fs.rmSync(dir, { recursive: true, force: true });
}

function test_noSecretWritesNothing() {
  const dir = tmpDir();
  const target = path.join(dir, "credentials.json");
  const { status, out } = run({ GOOGLE_APPLICATION_CREDENTIALS: target });
  assert(status === 0, "no secret: exit 0");
  assert(!fs.existsSync(target), "no secret: nothing is written");
  assert(out.includes("OPENCLAW_GCP_CREDENTIALS_B64 is not set"), "no secret: the log says so");
  const empty = run({ OPENCLAW_GCP_CREDENTIALS_B64: "  ", GOOGLE_APPLICATION_CREDENTIALS: target });
  assert(empty.status === 0 && !fs.existsSync(target), "blank secret: treated as not set");
  fs.rmSync(dir, { recursive: true, force: true });
}

function test_noTargetWritesNothing() {
  const { status, out } = run({ OPENCLAW_GCP_CREDENTIALS_B64: b64(ACCOUNT) });
  assert(status === 0, "no target path: exit 0");
  assert(
    out.includes("GOOGLE_APPLICATION_CREDENTIALS"),
    "no target path: the log names the missing key",
  );
  assert(!out.includes(MARKER), "no target path: the key is not logged");
  const relative = run({
    OPENCLAW_GCP_CREDENTIALS_B64: b64(ACCOUNT),
    GOOGLE_APPLICATION_CREDENTIALS: "relative/credentials.json",
  });
  assert(relative.status === 0, "relative target path: exit 0");
  assert(!fs.existsSync("relative/credentials.json"), "relative target path: nothing is written");
  assert(relative.out.includes("absolute"), "relative target path: the log says why");
}

function test_invalidSecretWritesNothing() {
  const dir = tmpDir();
  const target = path.join(dir, "credentials.json");
  const cases = {
    "not JSON": b64(`not json ${MARKER}`),
    "a JSON array": b64(JSON.stringify([MARKER])),
    "no type field": b64(JSON.stringify({ private_key: MARKER })),
    "raw JSON, not base64": ACCOUNT,
  };
  for (const [name, secret] of Object.entries(cases)) {
    const { status, out } = run({
      OPENCLAW_GCP_CREDENTIALS_B64: secret,
      GOOGLE_APPLICATION_CREDENTIALS: target,
    });
    assert(status === 0, `${name}: exit 0, so the gateway still boots`);
    assert(!fs.existsSync(target), `${name}: nothing is written`);
    assert(out.includes("not written"), `${name}: the log says the file was not written`);
    assert(!out.includes(MARKER), `${name}: the content is not logged`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

function test_replacesAnOlderFileAndNeverWritesThroughALink() {
  if (process.platform === "win32") {
    return;
  }
  const dir = tmpDir();
  const target = path.join(dir, "credentials.json");
  const outside = path.join(dir, "outside.txt");
  fs.writeFileSync(outside, "keep me");
  fs.symlinkSync(outside, target);
  const { status } = run({
    OPENCLAW_GCP_CREDENTIALS_B64: b64(ACCOUNT),
    GOOGLE_APPLICATION_CREDENTIALS: target,
  });
  assert(status === 0, "target is a link: exit 0");
  assert(
    fs.readFileSync(outside, "utf8") === "keep me",
    "target is a link: the link's target is untouched",
  );
  assert(
    !fs.lstatSync(target).isSymbolicLink(),
    "target is a link: the link is replaced by a file",
  );
  assert(
    fs.readFileSync(target, "utf8") === ACCOUNT,
    "target is a link: the file holds the secret",
  );
  const leftovers = fs.readdirSync(dir).filter((name) => name.includes(".tmp-"));
  assert(leftovers.length === 0, "no temporary file is left behind");
  fs.rmSync(dir, { recursive: true, force: true });
}

test_writesTheFilePrivately();
test_noSecretWritesNothing();
test_noTargetWritesNothing();
test_invalidSecretWritesNothing();
test_replacesAnOlderFileAndNeverWritesThroughALink();

process.stdout.write(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
