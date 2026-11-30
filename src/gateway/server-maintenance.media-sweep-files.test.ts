/**
 * The maintenance timers and the real media store together: a file a previous process left
 * on disk is removed by the first pass, with no save and no traffic.
 */
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { captureEnv } from "../test-utils/env.js";

vi.mock("../config/sessions/transcript-retention.js", () => ({
  createTranscriptRetentionRunner: () => ({ maybeRun: vi.fn() }),
}));
vi.mock("./server/health-state.js", () => ({ setBroadcastHealthUpdate: vi.fn() }));

describe("gateway maintenance sweeps real files left on disk", () => {
  let home = "";
  let envSnapshot: ReturnType<typeof captureEnv>;

  beforeAll(async () => {
    envSnapshot = captureEnv(["HOME", "USERPROFILE", "OPENCLAW_STATE_DIR"]);
    home = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-media-sweep-real-"));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.OPENCLAW_STATE_DIR = path.join(home, ".openclaw");
  });

  afterAll(async () => {
    vi.useRealTimers();
    envSnapshot.restore();
    await fs.rm(home, { recursive: true, force: true }).catch(() => {});
  });

  it("the first pass removes an old file and keeps a recent one", async () => {
    // The file is on disk before the timers exist, as it is after a restart; the store
    // keeps nothing in memory.
    const store = await import("../media/store.js");
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
    const inbound = path.join(store.getMediaDir(), "inbound");
    await fs.mkdir(inbound, { recursive: true });
    const leftover = path.join(inbound, "left-by-the-previous-process.jpg");
    const recent = path.join(inbound, "recent.jpg");
    await fs.writeFile(leftover, "x", { mode: 0o600 });
    await fs.writeFile(recent, "x", { mode: 0o600 });
    const old = new Date(Date.now() - store.MEDIA_TIMED_SWEEP_TTL_MS - 5_000);
    await fs.utimes(leftover, old, old);

    // Only the timers are faked: the clock the sweep compares ages with stays real.
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearInterval", "clearTimeout"] });
    const logError = vi.fn();
    const timers = startGatewayMaintenanceTimers({
      broadcast: vi.fn(),
      nodeSendToAllSubscribed: vi.fn(),
      getPresenceVersion: () => 0,
      getHealthVersion: () => 0,
      refreshGatewayHealthSnapshot: vi.fn(async () => ({}) as never),
      logHealth: { error: logError },
      dedupe: new Map(),
      chatAbortControllers: new Map(),
      chatRunState: { abortedRuns: new Map() },
      chatRunBuffers: new Map(),
      chatDeltaSentAt: new Map(),
      removeChatRun: vi.fn(),
      agentRunSeq: new Map(),
      nodeSendToSession: vi.fn(),
    });
    expect(fsSync.existsSync(leftover)).toBe(true); // control: nothing is swept at start
    vi.advanceTimersByTime(30_000);
    clearInterval(timers.tickInterval);
    clearInterval(timers.healthInterval);
    clearInterval(timers.dedupeCleanup);
    vi.useRealTimers();

    // The sweep is real file I/O: wait for it on the real clock.
    const deadline = Date.now() + 10_000;
    while (fsSync.existsSync(leftover) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(fsSync.existsSync(leftover)).toBe(false);
    expect(fsSync.existsSync(recent)).toBe(true);
    expect(logError).not.toHaveBeenCalled();
  });
});
