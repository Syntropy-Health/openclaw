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

/**
 * Any piece of the secret in the output: the base64 as given (the form the script holds),
 * or the decoded text. Checked on every run, so no case can forget it.
 */
function leaked(out, secret) {
  const compact = (secret ?? "").replace(/\s+/g, "");
  const forms = [compact];
  if (compact) {
    forms.push(Buffer.from(compact, "base64").toString("utf8"));
  }
  for (const form of forms) {
    for (let i = 0; i + 16 <= form.length; i += 4) {
      if (out.includes(form.slice(i, i + 16))) {
        return true;
      }
    }
  }
  return false;
}

function run(env) {
  const base = { PATH: process.env.PATH ?? "" };
  const result = spawnSync(process.execPath, [SCRIPT], {
    env: { ...base, ...env },
    encoding: "utf8",
  });
  const out = `${result.stdout}${result.stderr}`;
  if (leaked(out, env.OPENCLAW_GCP_CREDENTIALS_B64)) {
    fail += 1;
    process.stdout.write("  FAIL a piece of the secret is in the output\n");
  }
  return { status: result.status, out };
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "write-gcp-credentials-"));
}

function test_writesTheFilePrivately() {
  const dir = tmpDir();
  const target = path.join(dir, "nested", "credentials.json");
  const { status, out } = run({
    OPENCLAW_GCP_CREDENTIALS_B64: b64(ACCOUNT),
    OPENCLAW_GCP_CREDENTIALS_FILE: target,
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
  const { status, out } = run({ OPENCLAW_GCP_CREDENTIALS_FILE: target });
  assert(status === 0, "no secret: exit 0");
  assert(!fs.existsSync(target), "no secret: nothing is written");
  assert(out.includes("OPENCLAW_GCP_CREDENTIALS_B64 is not set"), "no secret: the log says so");
  const empty = run({ OPENCLAW_GCP_CREDENTIALS_B64: "  ", OPENCLAW_GCP_CREDENTIALS_FILE: target });
  assert(empty.status === 0 && !fs.existsSync(target), "blank secret: treated as not set");
  fs.rmSync(dir, { recursive: true, force: true });
}

function test_noTargetWritesNothing() {
  const { status, out } = run({ OPENCLAW_GCP_CREDENTIALS_B64: b64(ACCOUNT) });
  assert(status === 0, "no target path: exit 0");
  assert(
    out.includes("OPENCLAW_GCP_CREDENTIALS_FILE"),
    "no target path: the log names the missing key",
  );
  assert(!out.includes(MARKER), "no target path: the key is not logged");
  const relative = run({
    OPENCLAW_GCP_CREDENTIALS_B64: b64(ACCOUNT),
    OPENCLAW_GCP_CREDENTIALS_FILE: "relative/credentials.json",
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
      OPENCLAW_GCP_CREDENTIALS_FILE: target,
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
    OPENCLAW_GCP_CREDENTIALS_FILE: target,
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

function test_acceptsBase64WrappedInLines() {
  // `base64` on Linux wraps at 76 columns; a secret pasted that way must still work.
  const dir = tmpDir();
  const target = path.join(dir, "credentials.json");
  const wrapped = b64(ACCOUNT).replace(/(.{76})/g, "$1\n");
  assert(wrapped.includes("\n"), "wrapped secret: the input has line breaks");
  const { status } = run({
    OPENCLAW_GCP_CREDENTIALS_B64: wrapped,
    OPENCLAW_GCP_CREDENTIALS_FILE: target,
  });
  assert(status === 0, "wrapped secret: exit 0");
  assert(
    fs.existsSync(target) && fs.readFileSync(target, "utf8") === ACCOUNT,
    "wrapped secret: the file holds the decoded secret",
  );
  fs.rmSync(dir, { recursive: true, force: true });
}

function test_refusesCharactersThatAreNotBase64() {
  // Node's decoder skips characters outside the alphabet, so this still decodes to the
  // account JSON: only the script's own character check refuses it.
  const dir = tmpDir();
  const target = path.join(dir, "credentials.json");
  const good = b64(ACCOUNT);
  const dirty = `${good.slice(0, 20)}!.${good.slice(20)}`;
  assert(
    Buffer.from(dirty, "base64").toString("utf8") === ACCOUNT,
    "stray characters: the input would decode to the account if it were let through",
  );
  const { status, out } = run({
    OPENCLAW_GCP_CREDENTIALS_B64: dirty,
    OPENCLAW_GCP_CREDENTIALS_FILE: target,
  });
  assert(status === 0, "stray characters: exit 0");
  assert(!fs.existsSync(target), "stray characters: nothing is written");
  assert(out.includes("not written"), "stray characters: the log says so");
  fs.rmSync(dir, { recursive: true, force: true });
}

function test_aFailedWriteLeavesNothingBehind() {
  if (process.platform === "win32") {
    return;
  }
  // The target is a directory that is not empty, so the rename fails after the temporary
  // file (which holds the key) has been written.
  const dir = tmpDir();
  const target = path.join(dir, "credentials.json");
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, "occupied"), "x");
  const { status, out } = run({
    OPENCLAW_GCP_CREDENTIALS_B64: b64(ACCOUNT),
    OPENCLAW_GCP_CREDENTIALS_FILE: target,
  });
  assert(status === 0, "failed write: exit 0, so the gateway still boots");
  assert(fs.statSync(target).isDirectory(), "failed write: the target is untouched");
  const leftovers = fs.readdirSync(dir).filter((name) => name.includes(".tmp-"));
  assert(leftovers.length === 0, "failed write: no temporary file holding the key is left");
  assert(
    /could not write the credentials file \([A-Z]+\); it is not written/.test(out),
    "failed write: the log gives the error code",
  );
  assert(!out.includes(dir), "failed write: the log does not hold the path");
  assert(!out.includes("wrote the Google"), "failed write: no success line");
  if (process.getuid?.() !== 0) {
    // The directory cannot be written, so the temporary file cannot be created. An older
    // credentials file there must not stay behind as the identity; it cannot be removed
    // either, so the script must at least say the write failed and exit 0.
    const locked = path.join(dir, "locked");
    fs.mkdirSync(locked);
    const stale = path.join(locked, "credentials.json");
    fs.writeFileSync(stale, ACCOUNT);
    fs.chmodSync(locked, 0o500);
    const again = run({
      OPENCLAW_GCP_CREDENTIALS_B64: b64(ACCOUNT),
      OPENCLAW_GCP_CREDENTIALS_FILE: stale,
    });
    fs.chmodSync(locked, 0o700);
    assert(again.status === 0, "directory not writable: exit 0");
    assert(again.out.includes("could not write"), "directory not writable: the log says so");
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

function test_leavesAnExistingGoogleIdentityAlone() {
  // The file becomes the process's default Google identity. Where the operator has already
  // chosen one, or the token key (which signs in to Google with the default identity) is
  // configured, nothing is written, so that sign-in is exactly what it was.
  const cases = {
    "GOOGLE_APPLICATION_CREDENTIALS already set": {
      GOOGLE_APPLICATION_CREDENTIALS: "/somewhere/else.json",
    },
    "the token key is configured": { OPENCLAW_TOKEN_KEK_NAME: "projects/p/locations/l/key" },
  };
  for (const [name, extra] of Object.entries(cases)) {
    const dir = tmpDir();
    const target = path.join(dir, "credentials.json");
    fs.writeFileSync(target, ACCOUNT);
    const { status, out } = run({
      OPENCLAW_GCP_CREDENTIALS_B64: b64(ACCOUNT),
      OPENCLAW_GCP_CREDENTIALS_FILE: target,
      ...extra,
    });
    assert(status === 0, `${name}: exit 0`);
    assert(!fs.existsSync(target), `${name}: no file is written, and an older one is removed`);
    assert(out.includes("not written"), `${name}: the log says so`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const dir = tmpDir();
  const target = path.join(dir, "credentials.json");
  fs.writeFileSync(target, ACCOUNT);
  run({ OPENCLAW_GCP_CREDENTIALS_FILE: target });
  assert(!fs.existsSync(target), "no secret: an older file is removed");
  fs.writeFileSync(target, ACCOUNT);
  run({ OPENCLAW_GCP_CREDENTIALS_B64: "!!", OPENCLAW_GCP_CREDENTIALS_FILE: target });
  assert(!fs.existsSync(target), "invalid secret: an older file is removed");
  // A path set by mistake to some other file: only a credentials file is ever removed.
  fs.writeFileSync(target, JSON.stringify({ gateway: { port: 3000 } }));
  run({ OPENCLAW_GCP_CREDENTIALS_FILE: target });
  assert(fs.existsSync(target), "no secret: a file that is not a credentials file is kept");
  fs.writeFileSync(target, "not json");
  run({ OPENCLAW_GCP_CREDENTIALS_FILE: target });
  assert(fs.existsSync(target), "no secret: a file that is not JSON is kept");
  fs.rmSync(dir, { recursive: true, force: true });
}

const ROOT = path.join(path.dirname(SCRIPT), "..", "..");

function flyToml() {
  return fs.readFileSync(path.join(ROOT, "fly.toml"), "utf8");
}

function flyCommand() {
  return flyToml().match(/^app = "(sh -c '[^"]+')"$/m)?.[1] ?? "";
}

function test_theFlyCommandRunsTheScriptBeforeTheGateway() {
  // The provider looks for the credentials file once, when the gateway starts. So the
  // order in the Fly command is part of the contract, and so is the copy in the guide
  // that an operator pastes to put the command back.
  const command = flyCommand();
  assert(command !== "", "fly.toml: the app process is one sh -c command");
  const at = (text) => command.indexOf(text);
  const write = at("node /app/scripts/fly/write-gcp-credentials.mjs;");
  const unset = at("unset OPENCLAW_GCP_CREDENTIALS_B64;");
  const boot = at("node /app/scripts/fly/bootstrap-config.mjs &&");
  const gateway = at("exec node dist/index.js gateway");
  assert(
    write >= 0,
    "fly.toml: the credentials script runs, and its failure does not stop the boot",
  );
  assert(unset > write, "fly.toml: the secret leaves the environment once the file is written");
  assert(boot > unset, "fly.toml: the config boot script runs after it");
  assert(
    gateway > boot,
    "fly.toml: the gateway starts last, without the secret in its environment",
  );
  const guide = fs.readFileSync(path.join(ROOT, "docs", "install", "fly.md"), "utf8");
  assert(
    guide.includes(`--command "${command}"`),
    "docs/install/fly.md: the recovery step restores the same command as fly.toml",
  );
}

/**
 * Run the part of the Fly command that comes before the config boot script, against this
 * checkout's script and a temporary credentials path, and return the environment the
 * gateway would start with.
 */
function gatewayEnvironment(env, target) {
  const file = flyToml().match(/^OPENCLAW_GCP_CREDENTIALS_FILE = "([^"]+)"$/m)?.[1] ?? "";
  const inner = flyCommand().match(/^sh -c '(.*)'$/)?.[1] ?? "";
  const cut = inner.indexOf("node /app/scripts/fly/bootstrap-config.mjs");
  if (!file || cut < 0) {
    return null;
  }
  const prefix = inner
    .slice(0, cut)
    .replaceAll("/app/scripts/fly/write-gcp-credentials.mjs", SCRIPT)
    .replaceAll(file, target);
  const result = spawnSync("sh", ["-c", `${prefix} env`], {
    env: { PATH: process.env.PATH ?? "", OPENCLAW_GCP_CREDENTIALS_FILE: target, ...env },
    encoding: "utf8",
  });
  const vars = {};
  for (const line of result.stdout.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) {
      vars[line.slice(0, eq)] = line.slice(eq + 1);
    }
  }
  return vars;
}

function test_theFlyCommandSetsTheGoogleIdentityOnlyWhenTheFileWasWritten() {
  if (process.platform === "win32") {
    return;
  }
  assert(
    !/^GOOGLE_APPLICATION_CREDENTIALS\s*=/m.test(flyToml()),
    "fly.toml: [env] does not set GOOGLE_APPLICATION_CREDENTIALS for every machine",
  );
  const dir = tmpDir();
  const target = path.join(dir, "credentials.json");
  const KEY = "GOOGLE_APPLICATION_CREDENTIALS";

  const absent = gatewayEnvironment({}, target);
  assert(absent !== null, "fly.toml: the command and the credentials path can be read");
  assert(
    absent && !(KEY in absent),
    "no secret: the gateway starts with no GOOGLE_APPLICATION_CREDENTIALS, as before this change",
  );

  const present = gatewayEnvironment({ OPENCLAW_GCP_CREDENTIALS_B64: b64(ACCOUNT) }, target);
  assert(present?.[KEY] === target, "secret set: the gateway is pointed at the written file");
  assert(
    present && !("OPENCLAW_GCP_CREDENTIALS_B64" in present),
    "secret set: the secret is not in the gateway's environment",
  );
  fs.rmSync(target, { force: true });

  const kek = gatewayEnvironment(
    { OPENCLAW_GCP_CREDENTIALS_B64: b64(ACCOUNT), OPENCLAW_TOKEN_KEK_NAME: "projects/p/key" },
    target,
  );
  assert(
    kek && !(KEY in kek),
    "token key configured: the default Google identity is left unset, as before this change",
  );

  const own = gatewayEnvironment(
    { OPENCLAW_GCP_CREDENTIALS_B64: b64(ACCOUNT), [KEY]: "/somewhere/else.json" },
    target,
  );
  assert(own?.[KEY] === "/somewhere/else.json", "operator's own identity: it is left as set");
  fs.rmSync(dir, { recursive: true, force: true });
}

test_writesTheFilePrivately();
test_acceptsBase64WrappedInLines();
test_refusesCharactersThatAreNotBase64();
test_aFailedWriteLeavesNothingBehind();
test_theFlyCommandRunsTheScriptBeforeTheGateway();
test_leavesAnExistingGoogleIdentityAlone();
test_theFlyCommandSetsTheGoogleIdentityOnlyWhenTheFileWasWritten();
test_noSecretWritesNothing();
test_noTargetWritesNothing();
test_invalidSecretWritesNothing();
test_replacesAnOlderFileAndNeverWritesThroughALink();

process.stdout.write(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
