/** The media store is swept on the gateway's own maintenance timers, with no traffic needed. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cleanOldMedia = vi.fn(async (_ttlMs?: number, _maxDepth?: number) => {});
// Only the sweep is replaced: the age constant is the store's real export, so a change to
// it reaches this test through the wiring.
vi.mock("../media/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../media/store.js")>()),
  cleanOldMedia,
}));
const { MEDIA_TIMED_SWEEP_DEPTH, MEDIA_TIMED_SWEEP_TTL_MS } = await import("../media/store.js");
vi.mock("../config/sessions/transcript-retention.js", () => ({
  createTranscriptRetentionRunner: () => ({ maybeRun: vi.fn() }),
}));
vi.mock("./server/health-state.js", () => ({ setBroadcastHealthUpdate: vi.fn() }));

const { MEDIA_SWEEP_STALL_MS, startGatewayMaintenanceTimers } =
  await import("./server-maintenance.js");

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

  // The async advance lets each sweep settle before the next tick, as it does in a running
  // gateway; a sweep that has not settled makes the next tick skip (tested below).
  it("first sweep about 30s after start, then on every 60s tick, with no other call", async () => {
    const { stop } = start();
    expect(cleanOldMedia).toHaveBeenCalledTimes(0); // off the startup path
    await vi.advanceTimersByTimeAsync(29_000);
    expect(cleanOldMedia).toHaveBeenCalledTimes(0); // not before about 30s
    await vi.advanceTimersByTimeAsync(1_000);
    expect(cleanOldMedia).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000); // 60s: first tick
    expect(cleanOldMedia).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cleanOldMedia).toHaveBeenCalledTimes(3);
    stop();
  });

  it("every sweep uses the timed-sweep age and depth, not the store's defaults", async () => {
    const { stop } = start();
    await vi.advanceTimersByTimeAsync(150_000);
    expect(cleanOldMedia.mock.calls.length).toBe(3);
    for (const call of cleanOldMedia.mock.calls) {
      expect(call).toEqual([MEDIA_TIMED_SWEEP_TTL_MS, MEDIA_TIMED_SWEEP_DEPTH]);
    }
    stop();
  });

  it("a failing sweep is logged and never breaks the tick", async () => {
    cleanOldMedia.mockImplementation(async () => {
      throw new Error("boom");
    });
    const { stop, logError } = start();
    await vi.advanceTimersByTimeAsync(90_000);
    // The class is logged; the message is not.
    expect(logError).toHaveBeenCalledWith("media sweep failed: Error");
    expect(logError.mock.calls.flat().join(" ")).not.toContain("boom");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cleanOldMedia).toHaveBeenCalledTimes(3); // a failed sweep does not stop the next
    stop();
  });

  it("an fs error is logged by its code, never by its message", async () => {
    cleanOldMedia.mockImplementation(async () => {
      throw Object.assign(new Error("EACCES: permission denied, mkdir '/private/place'"), {
        code: "EACCES",
      });
    });
    const { stop, logError } = start();
    vi.advanceTimersByTime(30_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(logError).toHaveBeenCalledWith("media sweep failed: EACCES");
    expect(logError.mock.calls.flat().join(" ")).not.toContain("/private/place");
    stop();
  });

  it("a tick is skipped while the previous sweep is still running", async () => {
    let finish: () => void = () => {};
    cleanOldMedia.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const { stop } = start();
    vi.advanceTimersByTime(30_000);
    expect(cleanOldMedia).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(180_000); // three ticks while the first sweep has not finished
    expect(cleanOldMedia).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    vi.advanceTimersByTime(60_000);
    expect(cleanOldMedia).toHaveBeenCalledTimes(2); // control: sweeping resumes
    stop();
  });
  it("a sweep that never finishes is logged once and stops blocking the next one", async () => {
    const finishers: Array<() => void> = [];
    cleanOldMedia.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishers.push(resolve);
        }),
    );
    const { stop, logError } = start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(cleanOldMedia).toHaveBeenCalledTimes(1);
    // Short of the stall time: every tick is skipped and nothing is logged.
    await vi.advanceTimersByTimeAsync(MEDIA_SWEEP_STALL_MS - 60_000);
    expect(cleanOldMedia).toHaveBeenCalledTimes(1);
    expect(logError).not.toHaveBeenCalled();
    // Past it: one log line, and a new sweep starts.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(cleanOldMedia).toHaveBeenCalledTimes(2);
    expect(logError.mock.calls).toEqual([["media sweep failed: stalled"]]);
    // The stalled sweep settling late must not let a third sweep overlap the second.
    finishers[0]();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cleanOldMedia).toHaveBeenCalledTimes(2);
    // The second one finishing lets sweeping resume.
    finishers[1]();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cleanOldMedia).toHaveBeenCalledTimes(3);
    expect(logError).toHaveBeenCalledTimes(1);
    stop();
  });
  it("the stall time is ten minutes", () => {
    expect(MEDIA_SWEEP_STALL_MS).toBe(10 * 60_000);
  });

  it("sweeps that never finish are not replaced without limit", async () => {
    cleanOldMedia.mockImplementation(() => new Promise<void>(() => {}));
    const { stop, logError } = start();
    // An hour of ticks with nothing ever settling: the first sweep and one replacement.
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(cleanOldMedia).toHaveBeenCalledTimes(2);
    // One line per stalled sweep, not one per tick.
    expect(logError.mock.calls).toEqual([
      ["media sweep failed: stalled"],
      ["media sweep failed: stalled"],
    ]);
    stop();
  });

  it("a rejection that is not an Error is logged without its text", async () => {
    cleanOldMedia.mockImplementation(async () => {
      // oxlint-disable-next-line typescript/only-throw-error
      throw "a string that names /private/place";
    });
    const { stop, logError } = start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(logError).toHaveBeenCalledWith("media sweep failed: error");
    expect(logError.mock.calls.flat().join(" ")).not.toContain("/private/place");
    stop();
  });
});
