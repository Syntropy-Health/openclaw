import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GraphitiRestClient } from "../../extensions/memory-graphiti/client.js";
import { createAnthropicPayloadLogger } from "./anthropic-payload-log.js";
import { createCacheTrace } from "./cache-trace.js";
import { guardSessionManager } from "./session-tool-result-guard-wrapper.js";

/*
 * Guard: an image a caller sends is never persisted or forwarded to a store. Only a
 * placeholder is kept (type, size and a 12-hex hash prefix, in the session transcript).
 * This is a documented gateway guarantee.
 *
 * One image turn goes through each store's REAL write path, and the image's base64 and its
 * full sha256 must appear in none of them.
 *
 * LIMIT: this covers the stores that are on by default: the session transcript file, the
 * rows the Postgres persistence plugin writes, and what the memory plugin's own agent_end
 * hook sends. A new store or forwarder is not covered until it is added here.
 *
 * OUT OF SCOPE, and they DO write the image when switched on:
 * - the Anthropic payload log (anthropic-payload-log.ts) and the cache trace
 *   (cache-trace.ts). Both write the full request to a file. They are off by default; the
 *   last arm pins that default and that no config shipped in this repository turns the
 *   trace on. It does NOT cover the config a deployment actually runs with: a deployed
 *   gateway reads its own copy of the config, which can hold the trace switch on.
 * - the channel media store (src/media/store.ts), which saves attachments that arrive on a
 *   messaging channel. The HTTP image route this test covers does not use it.
 */

const persisted = vi.hoisted(() => ({ rows: [] as Array<{ role?: string; content?: string }> }));
vi.mock("../../extensions/persist-postgres/src/db.js", () => ({
  // The plugin's readiness check runs a tagged-template query; answer it with no rows.
  createPgClient: () => async () => [],
  ensureSchema: async () => {},
  purgeExpiredConversations: async () => 0,
  persistMessage: async (_sql: unknown, row: { role?: string; content?: string }) => {
    persisted.rows.push(row);
  },
}));

const FAILURE =
  "An image reached a store. The gateway guarantees that an image is never persisted or " +
  "forwarded to a store: only a placeholder is kept. " +
  "If you added a store or a forwarder for images, add it to this test.";

// Deterministic bytes that base64 does not compress into a repeating run. SMALL on purpose:
// the memory capture holds back any single entry longer than one batch (8,000 characters),
// which would hide a leak of a larger image from the memory arm.
const BYTES = Buffer.from(Array.from({ length: 1500 }, (_, i) => (i * 131 + (i >> 3) * 17) % 256));
const B64 = BYTES.toString("base64");
const SHA_FULL = crypto.createHash("sha256").update(BYTES).digest("hex");
const SHA12 = SHA_FULL.slice(0, 12);
const TYPED = "describe this image";
const REPLY = "A grey square on a white background.";

/** Every gateway config this repository ships, relative to this file. */
const SHIPPED_CONFIGS = ["../../openclaw.json", "../../nemoclaw/config/openclaw.json"];

/** What must never be stored: the image, any long run of it, and its full hash. */
const NEEDLES = [B64, B64.slice(1000, 1200), B64.slice(-200), SHA_FULL];

/** The image block as the HTTP route hands it on, and as a data: URL. */
const IMAGE_SHAPES: Record<string, unknown> = {
  base64: { type: "image", data: B64, mimeType: "image/jpeg" },
  dataUrl: { type: "image", data: `data:image/jpeg;base64,${B64}`, mimeType: "image/jpeg" },
};

function imageTurn(shape = "base64"): AgentMessage[] {
  return [
    { role: "user", content: [{ type: "text", text: TYPED }, IMAGE_SHAPES[shape]], timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: REPLY }], timestamp: 2 },
  ] as never;
}

function expectNoImage(stored: string): void {
  for (const needle of NEEDLES) {
    expect(stored.includes(needle), FAILURE).toBe(false);
  }
}

type Hook = (event: unknown, ctx: unknown) => unknown;

/** The part of the plugin api a plugin's register() touches; it records the hooks. */
function fakePluginApi(pluginConfig: Record<string, unknown>) {
  const hooks = new Map<string, Hook>();
  const noop = () => {};
  const api = {
    id: "guard",
    name: "guard",
    source: "test",
    config: {},
    pluginConfig,
    runtime: {},
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    registerTool: noop,
    registerHook: noop,
    registerHttpHandler: noop,
    registerHttpRoute: noop,
    registerChannel: noop,
    registerGatewayMethod: noop,
    registerCli: noop,
    registerService: noop,
    registerProvider: noop,
    registerCommand: noop,
    resolvePath: (p: string) => p,
    on: (name: string, handler: Hook) => {
      hooks.set(name, handler);
    },
  };
  return { api, hooks };
}

const tmpDirs: string[] = [];
afterEach(() => {
  persisted.rows.length = 0;
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "image-never-stored-"));
  tmpDirs.push(dir);
  return dir;
}

function readAllFiles(dir: string): string {
  let out = "";
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    out += entry.isDirectory() ? readAllFiles(full) : fs.readFileSync(full, "utf8");
  }
  return out;
}

describe("an image is never persisted or forwarded to a store", () => {
  it.each(Object.keys(IMAGE_SHAPES))(
    "the session transcript file keeps the placeholder only (%s)",
    (shape) => {
      const dir = tmpDir();
      const sm = guardSessionManager(SessionManager.create(dir, dir));
      for (const message of imageTurn(shape)) {
        sm.appendMessage(message);
      }
      const onDisk = readAllFiles(dir);
      // Control: the turn really was written.
      expect(onDisk).toContain(TYPED);
      expect(onDisk).toContain(REPLY);
      expectNoImage(onDisk);
      // And the placeholder stands in the image's place.
      expect(onDisk).toContain(`sha256:${SHA12}]`);
    },
  );

  /*
   * The plugin stores the PROMPT TEXT for the user row and the LAST ASSISTANT message for
   * the reply row. In production the user's image never reaches it: the runner calls
   * before_agent_start with the prompt alone, or, on the path where the early hook did not
   * run, with the session messages beside it. So today this arm cannot fail on the user row.
   * What it guards is a change that builds a row from the messages: the user row must stay
   * exactly the prompt, with either call shape.
   */
  it.each([
    ["the prompt alone", false],
    ["the prompt with the session messages", true],
  ])(
    "the Postgres persistence plugin writes the prompt and the reply only (%s)",
    async (_name, withMessages) => {
      const { default: plugin } = await import("../../extensions/persist-postgres/src/index.js");
      const { api, hooks } = fakePluginApi({ databaseUrl: "postgres://guard.invalid/none" });
      plugin.register(api as never);
      const ctx = { sessionKey: "agent:main:guard" };
      const messages = imageTurn();
      await hooks.get("before_agent_start")!(
        withMessages ? { prompt: TYPED, messages } : { prompt: TYPED },
        ctx,
      );
      await hooks.get("agent_end")!({ messages, success: true }, ctx);
      expect(persisted.rows.map((row) => row.role)).toEqual(["user", "assistant"]);
      expect(persisted.rows[0].content, FAILURE).toBe(TYPED);
      expect(persisted.rows[1].content).toContain(REPLY);
      expectNoImage(JSON.stringify(persisted.rows));
    },
  );

  it("the memory plugin's agent_end hook sends text blocks only", async () => {
    // The real plugin and its real client; only the two network calls are replaced.
    const sent = vi.spyOn(GraphitiRestClient.prototype, "addMessages").mockResolvedValue(undefined);
    vi.spyOn(GraphitiRestClient.prototype, "getEpisodes").mockResolvedValue([]);
    const { default: plugin } = await import("../../extensions/memory-graphiti/index.js");
    const { api, hooks } = fakePluginApi({
      serverUrl: "http://guard.invalid:8000",
      groupIdStrategy: "channel-sender",
      autoCapture: true,
    });
    plugin.register(api as never);
    await hooks.get("agent_end")!(
      { messages: imageTurn(), success: true },
      { messageProvider: "telegram", sessionKey: "agent:main:telegram:direct:7550000001" },
    );
    // Capture is not awaited by the hook: let it run.
    await vi.waitFor(() => expect(sent).toHaveBeenCalled());
    const payload = JSON.stringify(sent.mock.calls);
    // Control: the turn's text really was sent.
    expect(payload).toContain(TYPED);
    expect(payload).toContain(REPLY);
    expectNoImage(payload);
  });

  /*
   * The two debug logs write the FULL request, image included. The guarantee above holds
   * only while they are off, so their default is part of it.
   */
  it("the two debug payload logs are off unless switched on", () => {
    const dir = tmpDir();
    expect(createAnthropicPayloadLogger({ env: {} }), FAILURE).toBeNull();
    expect(createCacheTrace({ env: {} }), FAILURE).toBeNull();
    // A file path on its own does not switch either on.
    expect(
      createAnthropicPayloadLogger({
        env: { OPENCLAW_ANTHROPIC_PAYLOAD_LOG_FILE: path.join(dir, "payload.jsonl") },
      }),
      FAILURE,
    ).toBeNull();
    expect(
      createCacheTrace({ env: { OPENCLAW_CACHE_TRACE_FILE: path.join(dir, "trace.jsonl") } }),
      FAILURE,
    ).toBeNull();
    // Control: the switch is what turns each on.
    expect(
      createAnthropicPayloadLogger({
        env: {
          OPENCLAW_ANTHROPIC_PAYLOAD_LOG: "1",
          OPENCLAW_ANTHROPIC_PAYLOAD_LOG_FILE: path.join(dir, "payload.jsonl"),
        },
      }),
    ).not.toBeNull();
    expect(
      createCacheTrace({
        env: {
          OPENCLAW_CACHE_TRACE: "1",
          OPENCLAW_CACHE_TRACE_FILE: path.join(dir, "trace.jsonl"),
        },
      }),
    ).not.toBeNull();
    // The trace can also be turned on from config: no config shipped here may do it.
    for (const shippedConfig of SHIPPED_CONFIGS) {
      const shipped = JSON.parse(
        fs.readFileSync(fileURLToPath(new URL(shippedConfig, import.meta.url)), "utf8"),
      ) as { diagnostics?: { cacheTrace?: { enabled?: boolean } } };
      expect(
        shipped.diagnostics?.cacheTrace?.enabled ?? false,
        `${shippedConfig}: ${FAILURE}`,
      ).toBe(false);
    }
  });
});
