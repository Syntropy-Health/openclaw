#!/usr/bin/env node
/**
 * Smoke tests for bootstrap-config.mjs.
 *
 * Run with `node scripts/fly/bootstrap-config.test.mjs`. Exits 0 on success,
 * non-zero on failure. No vitest dep — keeps the script self-contained
 * inside the Docker image where vitest isn't installed.
 */

import { execSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SCRIPT = path.join(__dirname, "bootstrap-config.mjs");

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

/** Key-order-insensitive JSON (objects get sorted keys; arrays keep their order). */
function canonical(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .slice()
      .toSorted()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function setupTmp() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-config-"));
  return tmp;
}

function test_secondBootLeavesDataConfigUntouched() {
  process.stdout.write("test_secondBootLeavesDataConfigUntouched\n");
  // CTO #13223: a reboot must not rewrite /data/openclaw.json when nothing changed.
  const tmp = setupTmp();
  const app = path.join(tmp, "app.json");
  const data = path.join(tmp, "data.json");
  fs.writeFileSync(app, JSON.stringify({ plugins: { allow: ["syntropy"], entries: {} } }));
  fs.writeFileSync(data, JSON.stringify({ gateway: { mode: "local" }, plugins: { allow: [] } }));
  const env = { ...process.env, OPENCLAW_APP_CONFIG_PATH: app, OPENCLAW_CONFIG_PATH: data };
  execSync(`node ${SCRIPT}`, { env, stdio: "ignore" });
  const afterFirst = fs.readFileSync(data, "utf8");
  assert(
    JSON.parse(afterFirst).plugins.allow[0] === "syntropy",
    "first boot syncs the plugins block",
  );
  assert(JSON.parse(afterFirst).gateway.mode === "local", "first boot preserves runtime keys");
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(data, past, past);
  const mtimeBefore = fs.statSync(data).mtimeMs;
  execSync(`node ${SCRIPT}`, { env, stdio: "ignore" });
  assert(fs.readFileSync(data, "utf8") === afterFirst, "second boot: content identical");
  assert(
    fs.statSync(data).mtimeMs === mtimeBefore,
    "second boot: file NOT rewritten (mtime unchanged)",
  );
  // RED arm: a real plugins change in the image IS written.
  fs.writeFileSync(
    app,
    JSON.stringify({ plugins: { allow: ["syntropy", "twilio"], entries: {} } }),
  );
  execSync(`node ${SCRIPT}`, { env, stdio: "ignore" });
  assert(
    JSON.parse(fs.readFileSync(data, "utf8")).plugins.allow.includes("twilio"),
    "a changed plugins block IS written",
  );
  fs.rmSync(tmp, { recursive: true, force: true });
}

function test_seedsOnFirstBoot() {
  process.stdout.write("test_seedsOnFirstBoot\n");
  const tmp = setupTmp();
  const app = path.join(tmp, "app.json");
  // The data directory does not exist yet either: the script creates it.
  const data = path.join(tmp, "volume", "nested", "data.json");
  const appCfg = { plugins: { allow: ["syntropy"], entries: { syntropy: { enabled: true } } } };
  fs.writeFileSync(app, JSON.stringify(appCfg));
  const env = { ...process.env, OPENCLAW_APP_CONFIG_PATH: app, OPENCLAW_CONFIG_PATH: data };
  const out = execSync(`node ${SCRIPT}`, { env, encoding: "utf8" });
  assert(out.includes("(first boot)"), "missing config in a missing directory: seeded");
  assert(
    canonical(JSON.parse(fs.readFileSync(data, "utf8"))) === canonical(appCfg),
    "first boot: the seed is the image's config",
  );
  assert((fs.statSync(data).mode & 0o077) === 0, "first boot: the seed is owner-only");
  assert(
    fs.readdirSync(path.dirname(data)).length === 1,
    "first boot: no temp file is left beside the config",
  );
  fs.rmSync(tmp, { recursive: true, force: true });
}

function test_mergeLogicPreservesRuntimeKeys() {
  process.stdout.write("test_mergeLogicPreservesRuntimeKeys\n");
  // The real script: /data runtime keys remain, plugins are replaced, channels are not.
  const tmp = setupTmp();
  const app = path.join(tmp, "app.json");
  const data = path.join(tmp, "data.json");
  fs.writeFileSync(
    app,
    JSON.stringify({
      plugins: { allow: ["syntropy"], entries: { syntropy: { enabled: true } } },
      channels: { slack: { enabled: true }, whatsapp: { enabled: true } },
    }),
  );
  fs.writeFileSync(
    data,
    JSON.stringify({
      gateway: { auth: { token: "RUNTIME_TOKEN" } },
      talk: { apiKey: "RUNTIME_TALK_KEY" },
      plugins: { entries: { slack: { enabled: true } } },
      channels: {},
    }),
  );
  fs.chmodSync(data, 0o640);
  const env = { ...process.env, OPENCLAW_APP_CONFIG_PATH: app, OPENCLAW_CONFIG_PATH: data };
  execSync(`node ${SCRIPT}`, { env, stdio: "ignore" });
  const merged = JSON.parse(fs.readFileSync(data, "utf8"));
  assert(merged.gateway.auth.token === "RUNTIME_TOKEN", "runtime gateway token preserved");
  assert(merged.talk.apiKey === "RUNTIME_TALK_KEY", "runtime talk apiKey preserved");
  assert(merged.plugins.allow.includes("syntropy"), "plugins.allow now contains syntropy");
  assert(merged.plugins.entries.syntropy.enabled, "plugins.entries.syntropy.enabled=true");
  assert(merged.plugins.entries.slack === undefined, "plugins is replaced, not merged");
  assert(merged.channels.whatsapp === undefined, "channels NOT overwritten (avoids schema crash)");
  assert((fs.statSync(data).mode & 0o777) === 0o640, "a rewrite keeps the config's permissions");
  assert(
    canonical(fs.readdirSync(tmp).toSorted()) === canonical(["app.json", "data.json"]),
    "a rewrite leaves no temp file beside the config",
  );
  fs.rmSync(tmp, { recursive: true, force: true });
}

function test_corruptDataConfigFailsTheBootAndIsKept() {
  process.stdout.write("test_corruptDataConfigFailsTheBootAndIsKept\n");
  // An existing config that cannot be parsed must NOT be reseeded from the image: the
  // script fails, so the gateway does not start, and the file is left as it is.
  const tmp = setupTmp();
  const app = path.join(tmp, "app.json");
  const data = path.join(tmp, "data.json");
  const env = { ...process.env, OPENCLAW_APP_CONFIG_PATH: app, OPENCLAW_CONFIG_PATH: data };
  fs.writeFileSync(app, JSON.stringify({ plugins: { allow: ["syntropy"] } }));
  const corruptJson = "{not-valid-json";
  fs.writeFileSync(data, corruptJson);
  let code = 0;
  try {
    execSync(`node ${SCRIPT}`, { env, stdio: "ignore" });
  } catch (err) {
    code = err.status ?? 1;
  }
  assert(code !== 0, "corrupt /data fails the boot");
  assert(fs.readFileSync(data, "utf8") === corruptJson, "corrupt /data is not reseeded");
  fs.rmSync(tmp, { recursive: true, force: true });
}

function test_syncsSessionMaintenanceOnly() {
  process.stdout.write("test_syncsSessionMaintenanceOnly\n");
  // mono #544: session.maintenance (transcript retention) is image-owned; the rest
  // of `session` (dmScope) stays on /data.
  const tmp = setupTmp();
  const app = path.join(tmp, "app.json");
  const data = path.join(tmp, "data.json");
  const maintenance = { transcriptRetention: { maxAge: "30d", mode: "warn" } };
  fs.writeFileSync(
    app,
    JSON.stringify({ plugins: { allow: [] }, session: { dmScope: "main", maintenance } }),
  );
  fs.writeFileSync(
    data,
    JSON.stringify({ plugins: { allow: [] }, session: { dmScope: "per-channel-peer" } }),
  );
  const env = { ...process.env, OPENCLAW_APP_CONFIG_PATH: app, OPENCLAW_CONFIG_PATH: data };
  execSync(`node ${SCRIPT}`, { env, stdio: "ignore" });
  const after = JSON.parse(fs.readFileSync(data, "utf8"));
  assert(
    after.session?.maintenance?.transcriptRetention?.maxAge === "30d",
    "maintenance synced from image",
  );
  assert(after.session?.dmScope === "per-channel-peer", "dmScope stays the /data value");
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(data, past, past);
  const mtimeBefore = fs.statSync(data).mtimeMs;
  execSync(`node ${SCRIPT}`, { env, stdio: "ignore" });
  assert(fs.statSync(data).mtimeMs === mtimeBefore, "second boot with maintenance: not rewritten");
  // Only transcriptRetention is image-owned: an operator's /data pruneAfter survives.
  const edited = JSON.parse(fs.readFileSync(data, "utf8"));
  edited.session.maintenance.pruneAfter = "7d";
  fs.writeFileSync(data, JSON.stringify(edited, null, 2));
  execSync(`node ${SCRIPT}`, { env, stdio: "ignore" });
  const kept = JSON.parse(fs.readFileSync(data, "utf8"));
  assert(
    kept.session?.maintenance?.pruneAfter === "7d",
    "operator pruneAfter on /data survives a boot",
  );
  assert(
    kept.session?.maintenance?.transcriptRetention?.maxAge === "30d",
    "transcriptRetention still image-owned",
  );
  fs.rmSync(tmp, { recursive: true, force: true });
}

function test_scriptIsExecutable() {
  process.stdout.write("test_scriptIsExecutable\n");
  // Verify the script parses + runs the import structure correctly by
  // invoking with /app/openclaw.json absent on the test host (true on a
  // dev laptop). Expect a "[bootstrap-config]" log line and exit 0.
  try {
    const out = execSync(`node ${SCRIPT}`, {
      env: { ...process.env, OPENCLAW_CONFIG_PATH: "/tmp/should-not-exist.json" },
      encoding: "utf-8",
    });
    // On a host where /app/openclaw.json doesn't exist, expect the "missing" log.
    assert(out.includes("[bootstrap-config]"), "script produced [bootstrap-config] log line");
  } catch (err) {
    assert(false, `script threw: ${String(err).split("\n")[0]}`);
  }
}

function test_syncsAgentIdentityKeysOnly() {
  process.stdout.write("test_syncsAgentIdentityKeysOnly\n");
  // openclaw-shrineai-identity R2: agents.defaults.{workspace,skipBootstrap} are image-owned;
  // the operator's model (and the rest of agents.*) stays the /data value.
  const tmp = setupTmp();
  const app = path.join(tmp, "app.json");
  const data = path.join(tmp, "data.json");
  const identity = {
    workspace: "/opt/shrine/workspace",
    skipBootstrap: true,
    compaction: { memoryFlush: { enabled: false } },
  };
  fs.writeFileSync(
    app,
    JSON.stringify({
      plugins: { allow: [] },
      agents: { defaults: { model: { primary: "image/m" }, ...identity } },
    }),
  );
  fs.writeFileSync(
    data,
    JSON.stringify({
      plugins: { allow: [] },
      agents: {
        defaults: {
          model: { primary: "operator/m" },
          skipBootstrap: false,
          compaction: { memoryFlush: { softThresholdTokens: 900 } },
        },
      },
    }),
  );
  const env = { ...process.env, OPENCLAW_APP_CONFIG_PATH: app, OPENCLAW_CONFIG_PATH: data };
  execSync(`node ${SCRIPT}`, { env, stdio: "ignore" });
  const after = JSON.parse(fs.readFileSync(data, "utf8"));
  assert(
    after.agents?.defaults?.workspace === "/opt/shrine/workspace",
    "workspace synced from image",
  );
  assert(
    after.agents?.defaults?.skipBootstrap === true,
    "RED arm: a /data skipBootstrap:false is reset to the image value",
  );
  assert(
    after.agents?.defaults?.model?.primary === "operator/m",
    "operator model stays the /data value",
  );
  assert(
    after.agents?.defaults?.compaction?.memoryFlush?.enabled === false,
    "memory flush disabled from image (the workspace is read-only)",
  );
  assert(
    after.agents?.defaults?.compaction?.memoryFlush?.softThresholdTokens === 900,
    "operator flush threshold survives",
  );
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(data, past, past);
  const mtimeBefore = fs.statSync(data).mtimeMs;
  execSync(`node ${SCRIPT}`, { env, stdio: "ignore" });
  assert(
    fs.statSync(data).mtimeMs === mtimeBefore,
    "second boot with identity keys: not rewritten",
  );
}

function test_syncsResponsesImageLimitsOnly() {
  process.stdout.write("test_syncsResponsesImageLimitsOnly\n");
  // gateway.http.endpoints.responses.images is image-owned (per-turn image caps); the rest
  // of /data's gateway block (auth, mode, other endpoints, other responses keys) stays put.
  const tmp = setupTmp();
  const app = path.join(tmp, "app.json");
  const data = path.join(tmp, "data.json");
  const images = { maxBytes: 2097152, maxCount: 1 };
  fs.writeFileSync(
    app,
    JSON.stringify({
      plugins: { allow: [] },
      gateway: {
        mode: "image-mode",
        http: { endpoints: { responses: { enabled: true, images }, chatCompletions: {} } },
      },
    }),
  );
  const dataGateway = {
    mode: "local",
    auth: { mode: "token" },
    http: {
      endpoints: {
        responses: {
          enabled: false,
          maxBodyBytes: 1000,
          images: { maxBytes: 99, allowUrl: false },
        },
        chatCompletions: { enabled: true },
      },
    },
  };
  fs.writeFileSync(data, JSON.stringify({ plugins: { allow: [] }, gateway: dataGateway }));
  const env = { ...process.env, OPENCLAW_APP_CONFIG_PATH: app, OPENCLAW_CONFIG_PATH: data };
  execSync(`node ${SCRIPT}`, { env, stdio: "ignore" });
  const after = JSON.parse(fs.readFileSync(data, "utf8"));
  assert(
    canonical(after.gateway?.http?.endpoints?.responses?.images) ===
      canonical({ maxBytes: 2097152, maxCount: 1, allowUrl: false }),
    "responses.images merged per key: image keys win, operator allowUrl:false survives",
  );
  const expectedRest = structuredClone(dataGateway);
  delete expectedRest.http.endpoints.responses.images;
  const actualRest = structuredClone(after.gateway);
  delete actualRest.http.endpoints.responses.images;
  assert(canonical(actualRest) === canonical(expectedRest), "rest of /data gateway untouched");
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(data, past, past);
  const mtimeBefore = fs.statSync(data).mtimeMs;
  execSync(`node ${SCRIPT}`, { env, stdio: "ignore" });
  assert(fs.statSync(data).mtimeMs === mtimeBefore, "second boot with image limits: not rewritten");
  fs.rmSync(tmp, { recursive: true, force: true });
}

function test_operatorImageKeysSurviveAndAbsentAppKeyIsANoop() {
  process.stdout.write("test_operatorImageKeysSurviveAndAbsentAppKeyIsANoop\n");
  const tmp = setupTmp();
  const app = path.join(tmp, "app.json");
  const data = path.join(tmp, "data.json");
  const env = { ...process.env, OPENCLAW_APP_CONFIG_PATH: app, OPENCLAW_CONFIG_PATH: data };
  const operatorImages = { allowUrl: false, urlAllowlist: ["img.example.com"], maxBytes: 5 };
  const dataConfig = {
    plugins: { allow: [] },
    gateway: { http: { endpoints: { responses: { enabled: true, images: operatorImages } } } },
  };

  // 1) App sets caps: per-key merge keeps the operator's allowUrl/urlAllowlist.
  fs.writeFileSync(
    app,
    JSON.stringify({
      plugins: { allow: [] },
      gateway: { http: { endpoints: { responses: { images: { maxBytes: 9, maxCount: 1 } } } } },
    }),
  );
  fs.writeFileSync(data, JSON.stringify(dataConfig, null, 2));
  execSync(`node ${SCRIPT}`, { env, stdio: "ignore" });
  const merged = JSON.parse(fs.readFileSync(data, "utf8")).gateway.http.endpoints.responses.images;
  assert(merged.allowUrl === false, "operator allowUrl:false survives a boot");
  assert(
    canonical(merged.urlAllowlist) === canonical(["img.example.com"]),
    "urlAllowlist survives",
  );
  assert(merged.maxBytes === 9 && merged.maxCount === 1, "image-owned keys win");

  // 2) App has no responses.images: /data gateway untouched and the file is not rewritten.
  fs.writeFileSync(app, JSON.stringify({ plugins: { allow: [] } }));
  const raw = JSON.stringify(dataConfig, null, 2);
  fs.writeFileSync(data, raw);
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(data, past, past);
  const mtimeBefore = fs.statSync(data).mtimeMs;
  execSync(`node ${SCRIPT}`, { env, stdio: "ignore" });
  assert(fs.readFileSync(data, "utf8") === raw, "no app images key: /data bytes unchanged");
  assert(fs.statSync(data).mtimeMs === mtimeBefore, "no app images key: file not rewritten");
  fs.rmSync(tmp, { recursive: true, force: true });
}

function runBoot(env) {
  return execSync(`node ${SCRIPT}`, { env, encoding: "utf8" });
}

function test_forcesCacheTraceOffOnTheDataConfig() {
  process.stdout.write("test_forcesCacheTraceOffOnTheDataConfig\n");
  const tmp = setupTmp();
  const app = path.join(tmp, "app.json");
  const data = path.join(tmp, "data.json");
  const env = { ...process.env, OPENCLAW_APP_CONFIG_PATH: app, OPENCLAW_CONFIG_PATH: data };
  fs.writeFileSync(app, JSON.stringify({ plugins: { allow: ["syntropy"], entries: {} } }));

  // Every value that would switch the trace on becomes false; its sibling keys survive.
  for (const on of [true, "true", 1, "yes"]) {
    fs.writeFileSync(
      data,
      JSON.stringify({
        gateway: { mode: "local" },
        diagnostics: {
          otel: { enabled: true },
          cacheTrace: { enabled: on, filePath: "/data/logs/t.jsonl", includeMessages: true },
        },
      }),
    );
    const out = runBoot(env);
    const after = JSON.parse(fs.readFileSync(data, "utf8"));
    assert(
      after.diagnostics.cacheTrace.enabled === false,
      `cache trace ${JSON.stringify(on)} is forced to false`,
    );
    assert(
      after.diagnostics.cacheTrace.filePath === "/data/logs/t.jsonl" &&
        after.diagnostics.cacheTrace.includeMessages === true,
      `cache trace ${JSON.stringify(on)}: its other keys survive`,
    );
    assert(after.diagnostics.otel.enabled === true, "other diagnostics keys survive");
    assert(after.gateway.mode === "local", "runtime keys survive");
    assert(
      out.includes("set diagnostics.cacheTrace.enabled to false"),
      `cache trace ${JSON.stringify(on)}: the boot log says it was forced`,
    );
  }

  // Already off, or absent: nothing is added and a second boot rewrites nothing.
  for (const diagnostics of [
    { cacheTrace: { enabled: false } },
    { otel: { enabled: true } },
    undefined,
  ]) {
    const label = JSON.stringify(diagnostics);
    fs.writeFileSync(data, JSON.stringify({ gateway: { mode: "local" }, diagnostics }));
    const first = runBoot(env);
    const afterFirst = fs.readFileSync(data, "utf8");
    assert(
      canonical(JSON.parse(afterFirst).diagnostics) === canonical(diagnostics),
      `diagnostics ${label}: left exactly as it was`,
    );
    assert(
      !first.includes("cache trace was on"),
      `diagnostics ${label}: the boot log does not claim a change`,
    );
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(data, past, past);
    const mtimeBefore = fs.statSync(data).mtimeMs;
    runBoot(env);
    assert(
      fs.readFileSync(data, "utf8") === afterFirst && fs.statSync(data).mtimeMs === mtimeBefore,
      `diagnostics ${label}: second boot rewrites nothing`,
    );
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

function test_theConfigsOwnEnvBlockCannotSwitchTheCacheTraceOn() {
  process.stdout.write("test_theConfigsOwnEnvBlockCannotSwitchTheCacheTraceOn\n");
  const tmp = setupTmp();
  const app = path.join(tmp, "app.json");
  const data = path.join(tmp, "data.json");
  const env = { ...process.env, OPENCLAW_APP_CONFIG_PATH: app, OPENCLAW_CONFIG_PATH: data };
  const plugins = { allow: ["syntropy"], entries: {} };
  fs.writeFileSync(app, JSON.stringify({ plugins }));

  // The gateway copies the config's `env` block into its environment, where this switch
  // wins over diagnostics.cacheTrace.enabled. Both places it reads are cleared, whatever
  // the value; the other keys of the block survive.
  for (const value of ["1", "true", "0"]) {
    fs.writeFileSync(
      data,
      JSON.stringify({
        plugins,
        env: {
          OPENCLAW_CACHE_TRACE: value,
          KEEP_ME: "a",
          vars: { OPENCLAW_CACHE_TRACE: value, KEEP_ME_TOO: "b" },
        },
      }),
    );
    const out = runBoot(env);
    const after = JSON.parse(fs.readFileSync(data, "utf8"));
    assert(
      !Object.hasOwn(after.env, "OPENCLAW_CACHE_TRACE"),
      `env.OPENCLAW_CACHE_TRACE=${JSON.stringify(value)} is removed`,
    );
    assert(
      !Object.hasOwn(after.env.vars, "OPENCLAW_CACHE_TRACE"),
      `env.vars.OPENCLAW_CACHE_TRACE=${JSON.stringify(value)} is removed`,
    );
    assert(
      after.env.KEEP_ME === "a" && after.env.vars.KEEP_ME_TOO === "b",
      `value ${JSON.stringify(value)}: the other env keys survive`,
    );
    // The whole line is pinned, so it can carry the key's name and the path and nothing else.
    const removalLines = out.split("\n").filter((line) => line.includes("OPENCLAW_CACHE_TRACE"));
    assert(
      removalLines.length === 1 &&
        removalLines[0] ===
          `[bootstrap-config] removed OPENCLAW_CACHE_TRACE from the env block of ${data}`,
      `value ${JSON.stringify(value)}: the boot log says it was removed, and holds no value`,
    );
  }

  // No such key: the block is left exactly as it was and nothing is rewritten.
  // A value that is not a string (the gateway copies any truthy `vars` value) goes too.
  fs.writeFileSync(data, JSON.stringify({ plugins, env: { vars: { OPENCLAW_CACHE_TRACE: 1 } } }));
  runBoot(env);
  assert(
    !Object.hasOwn(JSON.parse(fs.readFileSync(data, "utf8")).env.vars, "OPENCLAW_CACHE_TRACE"),
    "env.vars.OPENCLAW_CACHE_TRACE=1 (a number) is removed",
  );

  // First boot: a switch in the IMAGE's config is not seeded onto the volume.
  const seedDir = path.join(tmp, "seed");
  fs.mkdirSync(seedDir);
  const seedApp = path.join(seedDir, "app.json");
  const seedData = path.join(seedDir, "data.json");
  fs.writeFileSync(
    seedApp,
    JSON.stringify({
      plugins,
      env: { OPENCLAW_CACHE_TRACE: "1", vars: { OPENCLAW_CACHE_TRACE: "1", KEEP_ME_TOO: "b" } },
    }),
  );
  const seedOut = runBoot({
    ...process.env,
    OPENCLAW_APP_CONFIG_PATH: seedApp,
    OPENCLAW_CONFIG_PATH: seedData,
  });
  const seeded = JSON.parse(fs.readFileSync(seedData, "utf8"));
  assert(
    !Object.hasOwn(seeded.env, "OPENCLAW_CACHE_TRACE") &&
      !Object.hasOwn(seeded.env.vars, "OPENCLAW_CACHE_TRACE") &&
      seeded.env.vars.KEEP_ME_TOO === "b",
    "first boot: the seeded config does not hold the switch, and keeps the block's other keys",
  );
  assert(
    seedOut.split("\n").filter((line) => line.includes("OPENCLAW_CACHE_TRACE")).length === 1 &&
      seedOut.includes(
        `[bootstrap-config] removed OPENCLAW_CACHE_TRACE from the env block of ${seedData}`,
      ),
    "first boot: the boot log says it was removed, once",
  );

  // Shapes that hold no such key, including ones a hand edit can leave: none may be
  // rewritten, and none may stop the boot.
  for (const block of [
    { KEEP_ME: "a", vars: { KEEP_ME_TOO: "b" } },
    { vars: {} },
    undefined,
    null,
    "x",
    [],
    { vars: null },
    { vars: "x" },
    { vars: [] },
  ]) {
    const label = JSON.stringify(block);
    fs.writeFileSync(data, JSON.stringify({ plugins, env: block }));
    const before = fs.readFileSync(data, "utf8");
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(data, past, past);
    const mtimeBefore = fs.statSync(data).mtimeMs;
    const res = bootResult(env);
    assert(res.code === 0, `env ${label}: the boot succeeds`);
    assert(
      fs.readFileSync(data, "utf8") === before && fs.statSync(data).mtimeMs === mtimeBefore,
      `env ${label}: the config keeps its bytes`,
    );
    assert(!res.out.includes("removed OPENCLAW_CACHE_TRACE"), `env ${label}: no removal is logged`);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

function test_aSeededConfigNeverStartsWithTheCacheTraceOn() {
  process.stdout.write("test_aSeededConfigNeverStartsWithTheCacheTraceOn\n");
  const tmp = setupTmp();
  const app = path.join(tmp, "app.json");
  const data = path.join(tmp, "data.json");
  const env = { ...process.env, OPENCLAW_APP_CONFIG_PATH: app, OPENCLAW_CONFIG_PATH: data };
  fs.writeFileSync(
    app,
    JSON.stringify({ plugins: { allow: [] }, diagnostics: { cacheTrace: { enabled: true } } }),
  );

  // First boot: no data config yet.
  let out = runBoot(env);
  assert(
    JSON.parse(fs.readFileSync(data, "utf8")).diagnostics.cacheTrace.enabled === false,
    "first-boot seed: cache trace is false",
  );
  assert(out.includes("set diagnostics.cacheTrace.enabled to false"), "first-boot seed: logged");

  // There is no second seed path: an unreadable data config fails the boot (see
  // test_anUnparseableConfigFailsTheBootAndIsKept), so the image's config never lands there.
  fs.rmSync(tmp, { recursive: true, force: true });
}

function backupsIn(dir) {
  return fs
    .readdirSync(dir)
    .filter((name) => name.includes(".replaced-") && name.endsWith(".bak"))
    .toSorted();
}

function bootResult(env) {
  try {
    return { code: 0, out: execSync(`node ${SCRIPT}`, { env, encoding: "utf8", stdio: "pipe" }) };
  } catch (err) {
    return { code: err.status ?? 1, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
}

function test_aCommentedConfigTheGatewayAcceptsIsKept() {
  process.stdout.write("test_aCommentedConfigTheGatewayAcceptsIsKept\n");
  const tmp = setupTmp();
  const app = path.join(tmp, "app.json");
  const data = path.join(tmp, "data.json");
  const env = { ...process.env, OPENCLAW_APP_CONFIG_PATH: app, OPENCLAW_CONFIG_PATH: data };
  const plugins = { allow: ["syntropy"], entries: {} };
  fs.writeFileSync(app, JSON.stringify({ plugins }));

  // 1) Values already right: the file keeps its bytes, comment and layout included.
  const commented = `{
  // set by hand
  "gateway": { "mode": "local", "auth": { "token": "operator-owned" }, },
  plugins: ${JSON.stringify(plugins)},
}
`;
  fs.writeFileSync(data, commented);
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(data, past, past);
  const mtimeBefore = fs.statSync(data).mtimeMs;
  let res = bootResult(env);
  assert(res.code === 0, "commented config: boot succeeds");
  assert(fs.readFileSync(data, "utf8") === commented, "commented config: kept byte for byte");
  assert(fs.statSync(data).mtimeMs === mtimeBefore, "commented config: not rewritten");
  assert(backupsIn(tmp).length === 0, "commented config, nothing to change: no copy made");
  assert(!res.out.includes("ERROR"), "commented config: not reported as unparseable");

  // 2) Values need a change: operator-owned keys survive, and the original is kept beside it.
  const stale = commented.replace(JSON.stringify(plugins), '{ "allow": [] }');
  fs.writeFileSync(data, stale);
  res = bootResult(env);
  const after = JSON.parse(fs.readFileSync(data, "utf8"));
  assert(after.plugins.allow[0] === "syntropy", "commented config: the sync still applies");
  assert(
    after.gateway.auth.token === "operator-owned" && after.gateway.mode === "local",
    "commented config: operator-owned keys survive the sync",
  );
  const kept = backupsIn(tmp);
  assert(kept.length === 1, "commented config rewritten: one copy of the original is kept");
  assert(
    kept.length === 1 && fs.readFileSync(path.join(tmp, kept[0]), "utf8") === stale,
    "commented config rewritten: the copy is the original, byte for byte",
  );

  // 3) The forced-off trace key applies to a commented config too.
  fs.writeFileSync(
    data,
    `{ /* note */ plugins: ${JSON.stringify(plugins)}, diagnostics: { cacheTrace: { enabled: true } } }`,
  );
  res = bootResult(env);
  assert(
    JSON.parse(fs.readFileSync(data, "utf8")).diagnostics.cacheTrace.enabled === false,
    "commented config: cache trace is forced to false",
  );
  fs.rmSync(tmp, { recursive: true, force: true });
}

function test_anUnparseableConfigFailsTheBootAndIsKept() {
  process.stdout.write("test_anUnparseableConfigFailsTheBootAndIsKept\n");
  const tmp = setupTmp();
  const app = path.join(tmp, "app.json");
  const data = path.join(tmp, "data.json");
  const env = { ...process.env, OPENCLAW_APP_CONFIG_PATH: app, OPENCLAW_CONFIG_PATH: data };
  fs.writeFileSync(app, JSON.stringify({ plugins: { allow: ["syntropy"] } }));
  const corrupt = '{ "gateway": { "auth": { "token": "operator-owned" } }, "agents": {';
  fs.writeFileSync(data, corrupt);
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(data, past, past);
  const mtimeBefore = fs.statSync(data).mtimeMs;
  const res = bootResult(env);
  assert(res.code !== 0, "unparseable config: the boot script fails");
  assert(fs.readFileSync(data, "utf8") === corrupt, "unparseable config: left byte for byte");
  assert(fs.statSync(data).mtimeMs === mtimeBefore, "unparseable config: not written at all");
  const kept = backupsIn(tmp);
  assert(kept.length === 1, "unparseable config: one copy is kept");
  const keptPath = kept.length === 1 ? path.join(tmp, kept[0]) : "";
  assert(
    keptPath !== "" && fs.readFileSync(keptPath, "utf8") === corrupt,
    "unparseable config: the copy is the original, byte for byte",
  );
  assert(
    keptPath !== "" && (fs.statSync(keptPath).mode & 0o077) === 0,
    "unparseable config: the copy is readable by its owner only",
  );
  const lines = res.out.split("\n").filter((line) => line.includes("ERROR"));
  assert(
    lines.some((line) => /cannot be parsed \(SyntaxError at line \d+ column \d+\)/.test(line)),
    "unparseable config: the log gives the error's class and position",
  );
  assert(
    lines.some(
      (line) =>
        line.includes(`fix ${data}, or remove it`) && keptPath !== "" && line.includes(keptPath),
    ),
    "unparseable config: one line says what to do and names the file and the copy",
  );
  assert(
    lines.some((line) => line.includes(`${data}.bak*`) && line.includes("docs/install/fly.md")),
    "unparseable config: the line names the gateway's own copies and the docs entry",
  );
  assert(!res.out.includes("operator-owned"), "unparseable config: no file content in the log");
  assert(!res.out.includes("seeded"), "unparseable config: nothing is seeded");

  // A machine that restarts in a loop reuses the copy: it cannot push older copies out.
  bootResult(env);
  bootResult(env);
  assert(backupsIn(tmp).length === 1, "unparseable config, same bytes again: the copy is reused");

  // An EMPTY file exists, so it is unparseable, not missing: an interrupted write leaves
  // one, and seeding over it would be the same silent replace.
  for (const [label, raw] of [
    ["empty file", ""],
    ["whitespace-only file", " \n"],
    ["non-object config", '["not", "a", "config"]'],
    ["null config", "null"],
    ["top-level number", "42"],
    ["top-level string", '"a string"'],
    ["top-level false", "false"],
  ]) {
    fs.writeFileSync(data, raw);
    const r = bootResult(env);
    assert(r.code !== 0, `${label}: the boot script fails`);
    assert(fs.readFileSync(data, "utf8") === raw, `${label}: left as it is`);
    assert(r.out.includes("cannot be parsed"), `${label}: reported as unparseable`);
  }

  // At most three copies are kept; the oldest go first.
  const first = backupsIn(tmp)[0];
  for (let i = 0; i < 4; i += 1) {
    fs.writeFileSync(data, `{ broken ${i}`);
    bootResult(env);
  }
  const final = backupsIn(tmp);
  assert(final.length === 3, "unparseable config: at most three copies are kept");
  assert(!final.includes(first), "unparseable config: the oldest copy is the one removed");
  assert(
    fs.readFileSync(path.join(tmp, final[2]), "utf8") === "{ broken 3",
    "unparseable config: the newest copy is the latest original",
  );

  // Removing the file is the documented way out: a MISSING file seeds from the image.
  fs.rmSync(data);
  const seededRun = bootResult(env);
  assert(seededRun.code === 0, "missing config: boot succeeds");
  assert(
    JSON.parse(fs.readFileSync(data, "utf8")).plugins.allow[0] === "syntropy",
    "missing config: seeded from the image",
  );
  fs.rmSync(tmp, { recursive: true, force: true });
}

function test_theBootScriptsImportsResolveFromThePackageRoot() {
  process.stdout.write("test_theBootScriptsImportsResolveFromThePackageRoot\n");
  // The image runs `node /app/scripts/fly/bootstrap-config.mjs` with /app as the working
  // directory. Run it the same way from this package's root: if any import failed to
  // resolve, node would exit non-zero before the script's first line.
  const root = path.resolve(__dirname, "..", "..");
  const tmp = setupTmp();
  const env = {
    ...process.env,
    OPENCLAW_APP_CONFIG_PATH: path.join(tmp, "absent.json"),
    OPENCLAW_CONFIG_PATH: path.join(tmp, "data.json"),
  };
  let out = "";
  let code = 0;
  try {
    out = execSync("node scripts/fly/bootstrap-config.mjs", { cwd: root, env, encoding: "utf8" });
  } catch (err) {
    code = err.status ?? 1;
  }
  assert(code === 0 && out.includes("nothing to do"), "the script loads and runs from the root");
  // Its one non-builtin import must be a runtime dependency of this package, resolved
  // from this package's own node_modules.
  const source = fs.readFileSync(SCRIPT, "utf8");
  const imports = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
  const external = imports.filter((name) => !name.startsWith("node:") && !name.startsWith("."));
  assert(canonical(external) === canonical(["json5"]), "the only external import is json5");
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert(
    typeof pkg.dependencies?.json5 === "string",
    "json5 is in dependencies, not devDependencies",
  );
  const resolved = createRequire(SCRIPT).resolve("json5");
  assert(
    fs.realpathSync(resolved).startsWith(fs.realpathSync(root) + path.sep),
    "json5 resolves inside this package",
  );
  fs.rmSync(tmp, { recursive: true, force: true });
}

function test_aConfigIsNotReplacedWhenItsCopyCannotBeWritten() {
  process.stdout.write("test_aConfigIsNotReplacedWhenItsCopyCannotBeWritten\n");
  if (process.getuid?.() === 0) {
    process.stdout.write("  skip (root ignores directory permissions)\n");
    return;
  }
  const tmp = setupTmp();
  const app = path.join(tmp, "app.json");
  const dir = path.join(tmp, "volume");
  fs.mkdirSync(dir);
  const data = path.join(dir, "data.json");
  const env = { ...process.env, OPENCLAW_APP_CONFIG_PATH: app, OPENCLAW_CONFIG_PATH: data };
  fs.writeFileSync(app, JSON.stringify({ plugins: { allow: ["syntropy"] } }));
  const corrupt = '{ "gateway": { "auth": { "token": "operator-owned" } }, ';
  fs.writeFileSync(data, corrupt);
  fs.chmodSync(dir, 0o500); // the file stays writable; no new file can be created beside it
  const res = bootResult(env);
  fs.chmodSync(dir, 0o700);
  assert(res.code !== 0, "copy cannot be written: the boot script fails");
  assert(
    fs.readFileSync(data, "utf8") === corrupt,
    "copy cannot be written: the file is left alone",
  );
  fs.rmSync(tmp, { recursive: true, force: true });
}

function test_aParseFailureLogsNoneOfTheFile() {
  process.stdout.write("test_aParseFailureLogsNoneOfTheFile\n");
  const tmp = setupTmp();
  const app = path.join(tmp, "app.json");
  const data = path.join(tmp, "data.json");
  const env = { ...process.env, OPENCLAW_APP_CONFIG_PATH: app, OPENCLAW_CONFIG_PATH: data };
  fs.writeFileSync(app, JSON.stringify({ plugins: { allow: [] } }));
  const value = "Zq7Xw9Kp4Vt2Ym8Rb";
  const shapes = {
    "bare value": `{"gateway":{"auth":{"token": ${value} }}}`,
    "after a quoted value": `{"gateway":{"auth":{"token": "${value}" "x"}}}`,
    "inside a quoted value": `{"gateway":{"auth":{"token": "${value}`,
  };
  for (const [label, raw] of Object.entries(shapes)) {
    fs.writeFileSync(data, raw);
    const res = bootResult(env);
    assert(res.out.includes("cannot be parsed"), `${label}: control, the failure is logged`);
    assert(/at line \d+ column \d+/.test(res.out), `${label}: the log gives the position`);
    let leaked = false;
    for (let i = 0; i + 3 <= value.length; i += 1) {
      leaked ||= res.out.includes(value.slice(i, i + 3));
    }
    assert(!leaked, `${label}: no three characters of the value are in the log`);
    assert(
      !new RegExp(`'[${value}]'|"[${value}]"`).test(res.out),
      `${label}: no single quoted character of the value is in the log`,
    );
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

/** Run the boot script under a file-size limit of `blocks` 512-byte blocks. */
function bootUnderFileSizeLimit(env, blocks) {
  try {
    const out = execSync(`ulimit -f ${blocks} && exec node ${SCRIPT}`, {
      env,
      encoding: "utf8",
      stdio: "pipe",
      shell: "/bin/sh",
    });
    return { code: 0, out };
  } catch (err) {
    return { code: err.status ?? 1, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
}

function test_aWriteThatDiesMidwayLeavesTheConfigAsItWas() {
  process.stdout.write("test_aWriteThatDiesMidwayLeavesTheConfigAsItWas\n");
  // The write is cut off partway by a file-size limit (the stand-in for a full volume or a
  // killed machine). A write in place would leave a truncated config; the temp-then-rename
  // write must leave the old one, byte for byte, and no temp file.
  const tmp = setupTmp();
  const app = path.join(tmp, "app.json");
  const dir = path.join(tmp, "volume");
  fs.mkdirSync(dir);
  const data = path.join(dir, "data.json");
  const env = { ...process.env, OPENCLAW_APP_CONFIG_PATH: app, OPENCLAW_CONFIG_PATH: data };
  const entries = {};
  for (let i = 0; i < 200; i += 1) {
    entries[`plugin-${i}`] = { enabled: true };
  }
  fs.writeFileSync(app, JSON.stringify({ plugins: { allow: ["syntropy"], entries } }));
  const before = JSON.stringify({ gateway: { auth: { token: "operator-owned" } }, plugins: {} });
  fs.writeFileSync(data, before);

  const res = bootUnderFileSizeLimit(env, 1);
  assert(res.code !== 0, "write cut off midway: the boot script fails");
  assert(fs.readFileSync(data, "utf8") === before, "write cut off midway: the config is intact");

  // Control: without the limit the same write goes through.
  const ok = bootResult(env);
  assert(
    ok.code === 0 &&
      Object.keys(JSON.parse(fs.readFileSync(data, "utf8")).plugins.entries).length === 200,
    "control: without the limit the write lands",
  );
  assert(
    canonical(fs.readdirSync(dir)) === canonical(["data.json"]),
    "after the next good write no temp file is left (a killed run's is cleared)",
  );

  // The seed too: cut off midway, it leaves NO config, not a partial one.
  fs.rmSync(data);
  const seed = bootUnderFileSizeLimit(env, 1);
  assert(seed.code !== 0, "seed cut off midway: the boot script fails");
  assert(!fs.existsSync(data), "seed cut off midway: no partial config takes the name");
  assert(bootResult(env).code === 0, "control: without the limit the seed lands");
  assert(
    canonical(fs.readdirSync(dir)) === canonical(["data.json"]),
    "after a good seed no temp file is left",
  );
  // A temp file left by a killed run is cleared by the next write.
  fs.writeFileSync(path.join(dir, "data.json.tmp-1-abc"), "partial");
  fs.writeFileSync(data, '{ "plugins": {} }');
  bootResult(env);
  assert(
    canonical(fs.readdirSync(dir)) === canonical(["data.json"]),
    "a stale temp file is cleared by the next write",
  );
  fs.rmSync(tmp, { recursive: true, force: true });
}

function test_aCommentedConfigIsNotRewrittenWhenItsCopyFails() {
  process.stdout.write("test_aCommentedConfigIsNotRewrittenWhenItsCopyFails\n");
  // The one place a rewrite would lose something (the comments) with no copy. The original
  // is larger than the file-size limit and the rewrite is smaller, so ONLY the copy fails.
  const tmp = setupTmp();
  const app = path.join(tmp, "app.json");
  const dir = path.join(tmp, "volume");
  fs.mkdirSync(dir);
  const data = path.join(dir, "data.json");
  const env = { ...process.env, OPENCLAW_APP_CONFIG_PATH: app, OPENCLAW_CONFIG_PATH: data };
  fs.writeFileSync(app, JSON.stringify({ plugins: { allow: ["syntropy"] } }));
  const commented = `{\n  // ${"a long note by the operator ".repeat(60)}\n  plugins: { allow: [] },\n}\n`;
  fs.writeFileSync(data, commented);
  const res = bootUnderFileSizeLimit(env, 1);
  assert(res.code !== 0, "copy fails before a rewrite: the boot script fails");
  assert(fs.readFileSync(data, "utf8") === commented, "copy fails before a rewrite: not rewritten");
  // Whether the process got an error or was killed on the limit, nothing carries a copy's
  // name: a copy is written under a temp name and renamed only when it is whole.
  assert(backupsIn(dir).length === 0, "copy fails before a rewrite: no partial copy is kept");
  // Control: the rewrite alone fits under the limit, so only the copy can have stopped it.
  fs.writeFileSync(data, '{ "plugins": { "allow": [] } }');
  assert(bootUnderFileSizeLimit(env, 1).code === 0, "control: the rewrite fits under the limit");
  assert(
    canonical(fs.readdirSync(dir)) === canonical(["data.json"]),
    "the next good run leaves no partial copy or temp file behind",
  );
  // A partial copy left by a killed run is cleared when the next copy is made.
  fs.writeFileSync(path.join(dir, "data.json.tmp-1-abc"), "{ half a co");
  fs.writeFileSync(data, "{ broken");
  bootResult(env);
  const left = fs.readdirSync(dir).toSorted();
  assert(
    left.length === 2 && left[0] === "data.json" && backupsIn(dir).length === 1,
    "a stale partial copy is cleared when the next copy is made",
  );
  assert(
    fs.readFileSync(path.join(dir, backupsIn(dir)[0]), "utf8") === "{ broken",
    "and that copy is whole",
  );
  fs.rmSync(tmp, { recursive: true, force: true });
}

function test_theSeedCannotClobberAnExistingConfig() {
  process.stdout.write("test_theSeedCannotClobberAnExistingConfig\n");
  // SHAPE PIN, not a behaviour test: the case is a config appearing between the script's
  // existence check and its seed write, which the real script gives no way to stage. The
  // seed must take the name with a link (fails if the name exists), never a rename.
  const source = fs.readFileSync(SCRIPT, "utf8");
  assert(
    /if \(replace\) \{\s+fs\.renameSync\(tmpPath, DATA_CONFIG\);\s+\} else \{\s+fs\.linkSync\(tmpPath, DATA_CONFIG\);/.test(
      source,
    ),
    "the seed links the temp file to the name; only a replace renames over it",
  );
  assert(!/fs\.writeFileSync\(DATA_CONFIG/.test(source), "nothing writes the config in place");
}

function test_aCopyNeverReplacesAnExistingCopy() {
  process.stdout.write("test_aCopyNeverReplacesAnExistingCopy\n");
  // SHAPE PIN, not a behaviour test: the copy's name carries the time to the millisecond
  // and the script already steps past a taken name, so a clash at the moment of naming
  // cannot be staged from outside. The copy must be flushed, then take its name with a
  // link (fails if the name exists), never a rename.
  const source = fs.readFileSync(SCRIPT, "utf8");
  const copy = source.slice(
    source.indexOf("function backupDataConfig("),
    source.indexOf("function writeConfigAtomic("),
  );
  assert(
    /fs\.fsyncSync\(fd\);[\s\S]*fs\.linkSync\(tmpPath, backupPath\);/.test(copy),
    "a copy is flushed, then linked to its name",
  );
  assert(!copy.includes("renameSync"), "a copy never takes its name by rename");
}

function test_copiesAreExactBytesAndPrunedByAge() {
  process.stdout.write("test_copiesAreExactBytesAndPrunedByAge\n");
  const tmp = setupTmp();
  const app = path.join(tmp, "app.json");
  const data = path.join(tmp, "data.json");
  const env = { ...process.env, OPENCLAW_APP_CONFIG_PATH: app, OPENCLAW_CONFIG_PATH: data };
  fs.writeFileSync(app, JSON.stringify({ plugins: { allow: ["syntropy"] } }));

  // Bytes that are not valid UTF-8 are copied exactly.
  const bytes = Buffer.concat([Buffer.from("{ broken "), Buffer.from([0xff, 0xfe, 0xc3, 0x28])]);
  fs.writeFileSync(data, bytes);
  bootResult(env);
  let kept = backupsIn(tmp);
  assert(
    kept.length === 1 && fs.readFileSync(path.join(tmp, kept[0])).equals(bytes),
    "invalid UTF-8: the copy is the same bytes",
  );
  bootResult(env);
  assert(backupsIn(tmp).length === 1, "invalid UTF-8, same bytes again: the copy is reused");
  fs.rmSync(path.join(tmp, kept[0]));

  // Three copies already there, set up so that name order and age order disagree and the
  // new copy is the OLDEST by timestamp (a clock that went backwards): their names sort
  // after anything written now, and their times are in the future.
  // Age decides which goes, and the copy just written is never the one.
  const base = `${path.basename(data)}.replaced-`;
  for (const [label, year, hoursAhead] of [
    ["newest by age", "9997", 3],
    ["middle by age", "9998", 2],
    ["oldest by age", "9999", 1],
  ]) {
    const name = path.join(tmp, `${base}${year}-01-01T00-00-00-000Z.bak`);
    fs.writeFileSync(name, label);
    const when = new Date(Date.now() + hoursAhead * 3_600_000);
    fs.utimesSync(name, when, when);
  }
  fs.writeFileSync(data, "{ newly broken");
  bootResult(env);
  kept = backupsIn(tmp);
  const contents = new Set(kept.map((name) => fs.readFileSync(path.join(tmp, name), "utf8")));
  assert(kept.length === 3, "pruning: three copies are kept");
  assert(contents.has("{ newly broken"), "pruning: the copy just written is never removed");
  assert(!contents.has("oldest by age"), "pruning: the oldest by age is the one removed");
  assert(
    contents.has("newest by age") && contents.has("middle by age"),
    "pruning: age decides, not the name",
  );
  fs.rmSync(tmp, { recursive: true, force: true });
}

function test_warnsWhenTheConfigUsesAnInclude() {
  process.stdout.write("test_warnsWhenTheConfigUsesAnInclude\n");
  const tmp = setupTmp();
  const app = path.join(tmp, "app.json");
  const data = path.join(tmp, "data.json");
  const env = { ...process.env, OPENCLAW_APP_CONFIG_PATH: app, OPENCLAW_CONFIG_PATH: data };
  const plugins = { allow: ["syntropy"] };
  fs.writeFileSync(app, JSON.stringify({ plugins }));
  const shapes = {
    "top level": { $include: "./more.json5", plugins },
    diagnostics: { plugins, diagnostics: { $include: "./diag.json5" } },
    cacheTrace: { plugins, diagnostics: { cacheTrace: { $include: "./trace.json5" } } },
    env: { plugins, env: { $include: "./env.json5" } },
    "env.vars": { plugins, env: { vars: { $include: "./vars.json5" } } },
  };
  for (const [label, config] of Object.entries(shapes)) {
    fs.writeFileSync(data, JSON.stringify(config, null, 2));
    const res = bootResult(env);
    assert(res.code === 0, `include at ${label}: boot succeeds`);
    assert(
      res.out.includes("WARN") &&
        res.out.includes("$include") &&
        res.out.includes("diagnostics or env block"),
      `include at ${label}: the log warns that the included block is not covered`,
    );
  }
  fs.writeFileSync(data, JSON.stringify({ plugins }, null, 2));
  assert(!bootResult(env).out.includes("WARN"), "control: no include, no warning");
  fs.rmSync(tmp, { recursive: true, force: true });
}

function test_anEmptyConfigPathFallsBackToTheDefault() {
  process.stdout.write("test_anEmptyConfigPathFallsBackToTheDefault\n");
  if (process.getuid?.() === 0 || fs.existsSync("/data")) {
    process.stdout.write("  skip (this machine can write the default path)\n");
    return;
  }
  const tmp = setupTmp();
  const app = path.join(tmp, "app.json");
  fs.writeFileSync(app, JSON.stringify({ plugins: { allow: [] } }));
  // An empty value must mean "not set": the script then goes for the default path, which
  // this machine cannot create, and the error names it.
  const res = bootResult({
    ...process.env,
    OPENCLAW_APP_CONFIG_PATH: app,
    OPENCLAW_CONFIG_PATH: "",
  });
  assert(res.code !== 0 && res.out.includes("'/data'"), "empty config path: the default is used");
  fs.rmSync(tmp, { recursive: true, force: true });
}

test_secondBootLeavesDataConfigUntouched();
test_seedsOnFirstBoot();
test_mergeLogicPreservesRuntimeKeys();
test_corruptDataConfigFailsTheBootAndIsKept();
test_syncsSessionMaintenanceOnly();
test_syncsAgentIdentityKeysOnly();
test_syncsResponsesImageLimitsOnly();
test_operatorImageKeysSurviveAndAbsentAppKeyIsANoop();
test_forcesCacheTraceOffOnTheDataConfig();
test_theConfigsOwnEnvBlockCannotSwitchTheCacheTraceOn();
test_aSeededConfigNeverStartsWithTheCacheTraceOn();
test_aCommentedConfigTheGatewayAcceptsIsKept();
test_anUnparseableConfigFailsTheBootAndIsKept();
test_theBootScriptsImportsResolveFromThePackageRoot();
test_aConfigIsNotReplacedWhenItsCopyCannotBeWritten();
test_aParseFailureLogsNoneOfTheFile();
test_aWriteThatDiesMidwayLeavesTheConfigAsItWas();
test_aCommentedConfigIsNotRewrittenWhenItsCopyFails();
test_theSeedCannotClobberAnExistingConfig();
test_aCopyNeverReplacesAnExistingCopy();
test_copiesAreExactBytesAndPrunedByAge();
test_warnsWhenTheConfigUsesAnInclude();
test_anEmptyConfigPathFallsBackToTheDefault();
test_scriptIsExecutable();

process.stdout.write(`\nresult: ${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
