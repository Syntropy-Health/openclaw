#!/usr/bin/env node
/**
 * Bootstrap /data/openclaw.json with the source-of-truth plugins/channels
 * config from /app/openclaw.json on every Fly boot.
 *
 * Why: openclaw resolves config from `$OPENCLAW_STATE_DIR/openclaw.json`
 * first (src/config/paths.ts:151-180). On Fly we set OPENCLAW_STATE_DIR=/data
 * to persist gateway runtime state (tokens, sessions). But the committed
 * /app/openclaw.json — which declares plugins.allow + plugins.entries — is
 * then ignored. Result: bundled plugins fall back to default-disabled and
 * syntropy (and others) never load. See monorepo#74.
 *
 * Strategy: at boot, REPLACE the `plugins` key on /data with /app's value,
 * leaving runtime-managed keys (gateway.auth.token, talk.apiKey, agents.*)
 * intact. If /data is empty (first boot), seed the file by copying /app
 * verbatim.
 *
 * The `channels` key is intentionally NOT overwritten because /app's
 * `channels.whatsapp.enabled` was rejected by the runtime config schema
 * (see merge-attempt incident 2026-05-13). Channels stay in /data; only
 * `plugins` is source-of-truth in /app, plus
 * `session.maintenance.transcriptRetention` (mono #544) and
 * `agents.defaults.{workspace,skipBootstrap}` (openclaw-shrineai-identity), plus
 * `gateway.http.endpoints.responses.images` (per-request image caps).
 *
 * The volume's config is read the way the gateway reads it (JSON5), so a file the gateway
 * accepts (comments, trailing commas) is never treated as corrupt.
 *
 * An EXISTING config that cannot be parsed at all (an empty file included) is never
 * replaced: it is copied beside itself, the script says what to do, and exits non-zero, so
 * the gateway does not start on settings nobody chose for this machine. Only a MISSING file
 * is seeded from the image.
 *
 * Every write of the volume's config goes to a temp file beside it and is renamed over it,
 * so a write that dies midway never leaves a truncated config (see writeConfigAtomic).
 *
 * Two effects of writing by rename, on a config that already exists:
 * - a config that is a SYMLINK is replaced by a regular file at that name (a write in place
 *   went through the link);
 * - a rewritten config is owned by the user running this script (a change only if another
 *   user, such as root, owned it). Its permission bits are kept.
 *
 * Not covered:
 * - A `diagnostics` or `env` block pulled in through the config's `$include` mechanism is
 *   not read here (the gateway resolves includes; this script does not), so the forced key
 *   and the removed switch below do not reach it. The script logs a warning when it sees one.
 * - JSON5 accepts `Infinity` and `NaN`; plain JSON does not, so on any rewrite such a value
 *   becomes `null`. The copy made before that rewrite holds the original.
 *
 * One key is forced, not synced: `diagnostics.cacheTrace.enabled` is set to false whenever
 * the config holds it on (see forceCacheTraceOff).
 * The same switch in the config's own `env` block is removed (see removeCacheTraceEnvSwitch).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import JSON5 from "json5";

// Overridable for tests only; the image always uses /app/openclaw.json.
const APP_CONFIG = process.env.OPENCLAW_APP_CONFIG_PATH || "/app/openclaw.json";
const DATA_CONFIG = process.env.OPENCLAW_CONFIG_PATH || "/data/openclaw.json";

function log(msg) {
  process.stdout.write(`[bootstrap-config] ${msg}\n`);
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf-8"));
}

// How many copies of a replaced volume config are kept beside it. Oldest go first.
const MAX_BACKUPS = 3;
const BACKUP_MARK = ".replaced-";

/** Key-order-insensitive serialisation, to tell "same values" from "same bytes". */
function canonical(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .toSorted()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Where a parse failed, WITHOUT the parser's message: the message can quote characters of
 * the file around the failure, and the file holds secrets.
 */
function describeParseError(err) {
  const name = err instanceof Error ? err.name : "Error";
  const line = Number.isInteger(err?.lineNumber) ? err.lineNumber : undefined;
  const column = Number.isInteger(err?.columnNumber) ? err.columnNumber : undefined;
  return line !== undefined && column !== undefined
    ? `${name} at line ${line} column ${column}`
    : `${name}, position unknown`;
}

/**
 * A run that was killed outright leaves its temp file behind (a partial config or a partial
 * copy). Clear those before writing a new one. Returns the prefix every temp file carries.
 */
function clearStaleTempFiles(dir) {
  const tmpPrefix = `${path.basename(DATA_CONFIG)}.tmp-`;
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith(tmpPrefix)) {
      fs.rmSync(path.join(dir, name), { force: true });
    }
  }
  return tmpPrefix;
}

/** The copies beside the config, oldest first by modification time (then by name). */
function listBackups(dir, prefix) {
  return fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && name.endsWith(".bak"))
    .map((name) => ({ name, mtimeMs: fs.statSync(path.join(dir, name)).mtimeMs }))
    .toSorted((a, b) => a.mtimeMs - b.mtimeMs || (a.name < b.name ? -1 : 1))
    .map((entry) => path.join(dir, entry.name));
}

/**
 * Copy the volume's config beside itself, so operator-owned settings (auth, model,
 * channels) are never lost. Works on BYTES, so the copy is identical whatever the file
 * holds. Owner-only: the file holds secrets. Keeps the newest MAX_BACKUPS copies, by
 * modification time, and never removes the copy it has just written. When the newest copy
 * already holds exactly these bytes it is reused, so a machine that restarts in a loop
 * cannot push older, different copies out.
 * Throws when the copy cannot be written: the caller must not touch the file then.
 */
function backupDataConfig(bytes) {
  const dir = path.dirname(DATA_CONFIG);
  const prefix = `${path.basename(DATA_CONFIG)}${BACKUP_MARK}`;
  const newest = listBackups(dir, prefix).at(-1);
  if (newest !== undefined && fs.readFileSync(newest).equals(bytes)) {
    return newest;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let backupPath = path.join(dir, `${prefix}${stamp}.bak`);
  for (let n = 1; fs.existsSync(backupPath); n += 1) {
    backupPath = path.join(dir, `${prefix}${stamp}-${n}.bak`);
  }
  // Written under a temp name first, so a copy cut off midway never carries a copy's name.
  const tmpPath = path.join(
    dir,
    `${clearStaleTempFiles(dir)}${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
  );
  let fd;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, bytes);
    // Flushed before it takes its name, so a machine killed right after cannot leave an
    // empty file under a copy's name.
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (!fs.readFileSync(tmpPath).equals(bytes)) {
      throw new Error(`backup ${backupPath} does not match the original`);
    }
    // A link, not a rename: it fails if the name is already taken, so no copy is replaced.
    fs.linkSync(tmpPath, backupPath);
    fs.rmSync(tmpPath, { force: true });
  } catch (err) {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
  const others = listBackups(dir, prefix).filter((entry) => entry !== backupPath);
  const keepOthers = Math.max(MAX_BACKUPS - 1, 0);
  // Not `slice(0, -keepOthers)`: with nothing else to keep that would remove nothing.
  const older = others.slice(0, Math.max(others.length - keepOthers, 0));
  for (const entry of older) {
    fs.rmSync(entry, { force: true });
  }
  return backupPath;
}

/**
 * Write the volume's config without ever leaving a partial file in its place: the text goes
 * to a temp file in the same directory (exclusive create, owner-only), is flushed to disk,
 * and only then takes the config's name. A write that dies midway (volume full, crash, the
 * machine killed) leaves the config as it was.
 *
 * `replace: true` renames over an existing config and keeps its permissions.
 * `replace: false` is the seed: it links the temp file to the name, which fails if a config
 * already exists there, so an existing file can never be clobbered.
 */
function writeConfigAtomic(text, { replace }) {
  const dir = path.dirname(DATA_CONFIG);
  const tmpPrefix = clearStaleTempFiles(dir);
  const tmpPath = path.join(
    dir,
    `${tmpPrefix}${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
  );
  let fd;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, text);
    if (replace) {
      fs.fchmodSync(fd, fs.statSync(DATA_CONFIG).mode & 0o777);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (replace) {
      fs.renameSync(tmpPath, DATA_CONFIG);
    } else {
      fs.linkSync(tmpPath, DATA_CONFIG);
      fs.rmSync(tmpPath, { force: true });
    }
  } catch (err) {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
  try {
    // Make the new name durable too. Best effort: not every filesystem allows it.
    const dirFd = fs.openSync(dir, "r");
    fs.fsyncSync(dirFd);
    fs.closeSync(dirFd);
  } catch {
    // The file itself is already flushed.
  }
}

/** True when `value` is an object that holds an `$include` directive. */
function holdsInclude(value) {
  return Boolean(value) && typeof value === "object" && Object.hasOwn(value, "$include");
}

/**
 * The cache trace writes full model requests (prompt, messages, images) to a file. It is a
 * debugging aid, and a deployed gateway must not keep it on from its config, where nothing
 * shows that it is on. Any value other than `false` becomes `false`; an absent key stays
 * absent (absent means off). The rest of `diagnostics` is untouched.
 *
 * The OPENCLAW_CACHE_TRACE environment variable still wins over the config. Set on the
 * machine (the process environment, or the `.env` file in the state directory) it stays a
 * deliberate operator switch, and this script does not touch it. Set inside the config's
 * own `env` block it is the same hidden switch as the key above, because the gateway
 * copies that block into its environment: see removeCacheTraceEnvSwitch.
 *
 * Mutates `config`. Returns true when it changed it.
 */
function forceCacheTraceOff(config) {
  const trace = config?.diagnostics?.cacheTrace;
  if (!trace || typeof trace !== "object" || Array.isArray(trace)) {
    return false;
  }
  if (trace.enabled === undefined || trace.enabled === false) {
    return false;
  }
  trace.enabled = false;
  return true;
}

const CACHE_TRACE_ENV_SWITCH = "OPENCLAW_CACHE_TRACE";

/**
 * Remove the cache trace switch from the config's `env` block (`env.<KEY>` and
 * `env.vars.<KEY>`, the two places the gateway reads in this file). Any value is removed:
 * with the key gone the trace follows diagnostics.cacheTrace.enabled, which is forced off
 * above. An absent key stays absent, and every other key of the block is untouched.
 *
 * Not covered: an `env` block the config pulls in with `$include` (this script does not
 * resolve includes; it warns when it sees one).
 *
 * Mutates `config`. Returns true when it changed it.
 */
function removeCacheTraceEnvSwitch(config) {
  const block = config?.env;
  if (!block || typeof block !== "object" || Array.isArray(block)) {
    return false;
  }
  let removed = false;
  if (Object.hasOwn(block, CACHE_TRACE_ENV_SWITCH)) {
    delete block[CACHE_TRACE_ENV_SWITCH];
    removed = true;
  }
  const vars = block.vars;
  if (vars && typeof vars === "object" && !Array.isArray(vars)) {
    if (Object.hasOwn(vars, CACHE_TRACE_ENV_SWITCH)) {
      delete vars[CACHE_TRACE_ENV_SWITCH];
      removed = true;
    }
  }
  return removed;
}

function logCacheTraceEnvSwitchRemoved(filePath) {
  log(`removed ${CACHE_TRACE_ENV_SWITCH} from the env block of ${filePath}`);
}

function logCacheTraceForced(filePath) {
  log(`cache trace was on in ${filePath}: set diagnostics.cacheTrace.enabled to false`);
}

function main() {
  if (!fs.existsSync(APP_CONFIG)) {
    log(`source ${APP_CONFIG} missing — nothing to do`);
    return;
  }

  const appConfig = readJson(APP_CONFIG);
  // Covers the first-boot seed below: a seeded config never starts with the trace on.
  const seedTraceForced = forceCacheTraceOff(appConfig);
  const seedEnvSwitchRemoved = removeCacheTraceEnvSwitch(appConfig);
  const dataDir = path.dirname(DATA_CONFIG);
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  if (!fs.existsSync(DATA_CONFIG)) {
    writeConfigAtomic(JSON.stringify(appConfig, null, 2), { replace: false });
    log(`seeded ${DATA_CONFIG} from ${APP_CONFIG} (first boot)`);
    if (seedTraceForced) {
      logCacheTraceForced(DATA_CONFIG);
    }
    if (seedEnvSwitchRemoved) {
      logCacheTraceEnvSwitchRemoved(DATA_CONFIG);
    }
    return;
  }

  let dataConfig;
  const dataBytes = fs.readFileSync(DATA_CONFIG);
  const dataRaw = dataBytes.toString("utf8");
  let parseError;
  try {
    dataConfig = JSON5.parse(dataRaw);
  } catch (err) {
    parseError = describeParseError(err);
  }
  if (!parseError && (!dataConfig || typeof dataConfig !== "object" || Array.isArray(dataConfig))) {
    parseError = "not a config object";
  }
  if (parseError) {
    // Fail the boot: the file is left exactly as it is, and the gateway must not start on
    // the image's defaults in its place. The copy is a second record, not a replacement.
    const backupPath = backupDataConfig(dataBytes);
    log(`ERROR: ${DATA_CONFIG} cannot be parsed (${parseError}). The gateway is not started.`);
    log(
      `ERROR: fix ${DATA_CONFIG}, or remove it to start from the image's config; ` +
        `a copy of it is at ${backupPath}. Earlier copies the gateway made are ` +
        `${DATA_CONFIG}.bak*; steps: docs/install/fly.md, "Boot stops: the config cannot be parsed"`,
    );
    process.exitCode = 1;
    return;
  }

  const valuesBefore = canonical(dataConfig);

  if (
    holdsInclude(dataConfig) ||
    holdsInclude(dataConfig.diagnostics) ||
    holdsInclude(dataConfig.diagnostics?.cacheTrace) ||
    holdsInclude(dataConfig.env) ||
    holdsInclude(dataConfig.env?.vars)
  ) {
    log(
      `WARN: ${DATA_CONFIG} uses $include; an included diagnostics or env block is not read ` +
        `here, so the cache trace switch is not forced off inside it`,
    );
  }

  if (appConfig.plugins) {
    dataConfig.plugins = appConfig.plugins;
  }
  // session.maintenance.transcriptRetention is image-owned too (mono #544): it is a
  // go-live precondition and must not depend on hand-editing the volume. ONLY that
  // key is synced, so operator edits to the rest of session.maintenance (pruneAfter,
  // maxEntries, rotateBytes, core mode) and of `session` survive. Changing it (e.g.
  // flipping to "enforce") is an image change + redeploy, not a /data edit.
  const retention = appConfig.session?.maintenance?.transcriptRetention;
  if (retention) {
    dataConfig.session = {
      ...dataConfig.session,
      maintenance: { ...dataConfig.session?.maintenance, transcriptRetention: retention },
    };
  }

  // The agent identity is image-owned too (openclaw-shrineai-identity R2): the default
  // agent's workspace points at the image's read-only identity dir, and first-run
  // bootstrap is off, so no redeploy or fresh volume can bring the generic persona back.
  // ONLY these two agents.defaults keys are synced; the model and the rest of agents.*
  // stay operator-owned on /data.
  const appDefaults = appConfig.agents?.defaults ?? {};
  const identityKeys = {};
  for (const key of ["workspace", "skipBootstrap"]) {
    if (appDefaults[key] !== undefined) {
      identityKeys[key] = appDefaults[key];
    }
  }
  // The image workspace is read-only, so the pre-compaction memory flush (which writes
  // memory/*.md into the workspace) is image-owned too: ONLY its `enabled` flag is synced.
  const flushEnabled = appDefaults.compaction?.memoryFlush?.enabled;
  if (Object.keys(identityKeys).length > 0 || flushEnabled !== undefined) {
    const defaults = { ...dataConfig.agents?.defaults, ...identityKeys };
    if (flushEnabled !== undefined) {
      defaults.compaction = {
        ...defaults.compaction,
        memoryFlush: { ...defaults.compaction?.memoryFlush, enabled: flushEnabled },
      };
    }
    dataConfig.agents = { ...dataConfig.agents, defaults };
  }

  // The /v1/responses image caps (maxBytes, maxCount, ...) are image-owned too: ONLY
  // gateway.http.endpoints.responses.images is synced, and it is MERGED per key, so an
  // operator's /data allowUrl/urlAllowlist survive and the rest of /data's gateway block
  // (auth, mode, other endpoints, other responses keys) stays operator-owned.
  // Note: being a merge, a key REMOVED from /app's responses.images stays on /data until
  // it is removed there too.
  const responsesImages = appConfig.gateway?.http?.endpoints?.responses?.images;
  if (responsesImages) {
    const gateway = dataConfig.gateway ?? {};
    const http = gateway.http ?? {};
    const endpoints = http.endpoints ?? {};
    dataConfig.gateway = {
      ...gateway,
      http: {
        ...http,
        endpoints: {
          ...endpoints,
          responses: {
            ...endpoints.responses,
            images: { ...endpoints.responses?.images, ...responsesImages },
          },
        },
      },
    };
  }

  const traceForced = forceCacheTraceOff(dataConfig);
  const envSwitchRemoved = removeCacheTraceEnvSwitch(dataConfig);

  // Write only when the content changes: an unchanged config keeps its bytes and
  // mtime, so a reboot is idempotent (CTO #13223).
  // "Changes" means VALUES: a file whose values are already right keeps its bytes, so a
  // hand-edited file (comments, its own layout) is not rewritten for nothing.
  const next = JSON.stringify(dataConfig, null, 2);
  if (dataRaw === next || canonical(dataConfig) === valuesBefore) {
    log(`plugins already in sync with ${APP_CONFIG}; ${DATA_CONFIG} unchanged`);
    return;
  }
  // A rewrite is plain JSON: it drops comments (and any byte that is not valid UTF-8).
  // Keep the hand-edited original beside it.
  let strictJson = Buffer.from(dataRaw, "utf8").equals(dataBytes);
  try {
    JSON.parse(dataRaw);
  } catch {
    strictJson = false;
  }
  if (!strictJson) {
    const backupPath = backupDataConfig(dataBytes);
    log(`${DATA_CONFIG} is rewritten as plain JSON; the original is kept at ${backupPath}`);
  }
  writeConfigAtomic(next, { replace: true });
  if (traceForced) {
    logCacheTraceForced(DATA_CONFIG);
  }
  if (envSwitchRemoved) {
    logCacheTraceEnvSwitchRemoved(DATA_CONFIG);
  }
  const allowCount = appConfig.plugins?.allow?.length ?? 0;
  const entriesCount = Object.keys(appConfig.plugins?.entries ?? {}).length;
  log(
    `synced plugins from ${APP_CONFIG} → ${DATA_CONFIG} (allow=${allowCount} entries=${entriesCount})`,
  );
}

main();
