/** The media store is swept on the gateway's own maintenance timers, with no traffic needed. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cleanOldMedia = vi.fn(async (_ttlMs?: number) => {});
vi.mock("../media/store.js", () => ({
  cleanOldMedia,
  MEDIA_TIMED_SWEEP_TTL_MS: 30 * 60_000,
}));
vi.mock("../config/sessions/transcript-retention.js", () => ({
  createTranscriptRetentionRunner: () => ({ maybeRun: vi.fn() }),
}));
vi.mock("./server/health-state.js", () => ({ setBroadcastHealthUpdate: vi.fn() }));

const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");

function start(logError = vi.fn()) {
  const t = startGatewayMaintenanceTimers({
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
  const stop = () => {
    clearInterval(t.tickInterval);
    clearInterval(t.healthInterval);
    clearInterval(t.dedupeCleanup);
  };
  return { stop, logError };
}

describe("gateway maintenance sweeps the media store on a timer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    cleanOldMedia.mockReset();
    cleanOldMedia.mockImplementation(async () => {});
  });
  afterEach(() => vi.useRealTimers());

  it("first sweep about 30s after start, then on every 60s tick, with no other call", () => {
    const { stop } = start();
    expect(cleanOldMedia).toHaveBeenCalledTimes(0); // off the startup path
    vi.advanceTimersByTime(30_000);
    expect(cleanOldMedia).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(30_000); // 60s: first tick
    expect(cleanOldMedia).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(60_000);
    expect(cleanOldMedia).toHaveBeenCalledTimes(3);
    stop();
  });

  it("every sweep uses the timed-sweep age, not the store's short default", () => {
    const { stop } = start();
    vi.advanceTimersByTime(150_000);
    expect(cleanOldMedia.mock.calls.length).toBeGreaterThan(0);
    for (const call of cleanOldMedia.mock.calls) {
      expect(call).toEqual([30 * 60_000]);
    }
    stop();
  });

  it("a failing sweep is logged and never breaks the tick", async () => {
    cleanOldMedia.mockImplementation(async () => {
      throw new Error("boom");
    });
    const { stop, logError } = start();
    expect(() => vi.advanceTimersByTime(90_000)).not.toThrow();
    await vi.advanceTimersByTimeAsync(0); // let the rejections settle
    // The class is logged; the message, which can name a stored file, is not.
    expect(logError).toHaveBeenCalledWith("media sweep failed: Error");
    expect(logError.mock.calls.flat().join(" ")).not.toContain("boom");
    vi.advanceTimersByTime(60_000);
    expect(cleanOldMedia.mock.calls.length).toBeGreaterThanOrEqual(3);
    stop();
  });
});
