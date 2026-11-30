import type { HealthSummary } from "../commands/health.js";
import { createTranscriptRetentionRunner } from "../config/sessions/transcript-retention.js";
import {
  cleanOldMedia,
  MEDIA_TIMED_SWEEP_DEPTH,
  MEDIA_TIMED_SWEEP_TTL_MS,
} from "../media/store.js";
import { abortChatRunById, type ChatAbortControllerEntry } from "./chat-abort.js";
import type { ChatRunEntry } from "./server-chat.js";
import {
  DEDUPE_MAX,
  DEDUPE_TTL_MS,
  HEALTH_REFRESH_INTERVAL_MS,
  TICK_INTERVAL_MS,
} from "./server-constants.js";
import type { DedupeEntry } from "./server-shared.js";
import { formatError } from "./server-utils.js";
import { setBroadcastHealthUpdate } from "./server/health-state.js";

/** A media sweep still running after this long is treated as stalled (see runMediaSweep). */
export const MEDIA_SWEEP_STALL_MS = 10 * 60_000;
/** How many media sweeps may be left running at once: the stalled one and its replacement. */
export const MEDIA_SWEEP_MAX_UNSETTLED = 2;

export function startGatewayMaintenanceTimers(params: {
  broadcast: (
    event: string,
    payload: unknown,
    opts?: {
      dropIfSlow?: boolean;
      stateVersion?: { presence?: number; health?: number };
    },
  ) => void;
  nodeSendToAllSubscribed: (event: string, payload: unknown) => void;
  getPresenceVersion: () => number;
  getHealthVersion: () => number;
  refreshGatewayHealthSnapshot: (opts?: { probe?: boolean }) => Promise<HealthSummary>;
  logHealth: { error: (msg: string) => void };
  dedupe: Map<string, DedupeEntry>;
  chatAbortControllers: Map<string, ChatAbortControllerEntry>;
  chatRunState: { abortedRuns: Map<string, number> };
  chatRunBuffers: Map<string, string>;
  chatDeltaSentAt: Map<string, number>;
  removeChatRun: (
    sessionId: string,
    clientRunId: string,
    sessionKey?: string,
  ) => ChatRunEntry | undefined;
  agentRunSeq: Map<string, number>;
  nodeSendToSession: (sessionKey: string, event: string, payload: unknown) => void;
}): {
  tickInterval: ReturnType<typeof setInterval>;
  healthInterval: ReturnType<typeof setInterval>;
  dedupeCleanup: ReturnType<typeof setInterval>;
} {
  setBroadcastHealthUpdate((snap: HealthSummary) => {
    params.broadcast("health", snap, {
      stateVersion: {
        presence: params.getPresenceVersion(),
        health: params.getHealthVersion(),
      },
    });
    params.nodeSendToAllSubscribed("health", snap);
  });

  // periodic keepalive
  const tickInterval = setInterval(() => {
    const payload = { ts: Date.now() };
    params.broadcast("tick", payload, { dropIfSlow: true });
    params.nodeSendToAllSubscribed("tick", payload);
  }, TICK_INTERVAL_MS);

  // periodic health refresh to keep cached snapshot warm
  const healthInterval = setInterval(() => {
    void params
      .refreshGatewayHealthSnapshot({ probe: true })
      .catch((err) => params.logHealth.error(`refresh failed: ${formatError(err)}`));
  }, HEALTH_REFRESH_INTERVAL_MS);

  // Prime cache so first client gets a snapshot without waiting.
  void params
    .refreshGatewayHealthSnapshot({ probe: true })
    .catch((err) => params.logHealth.error(`initial refresh failed: ${formatError(err)}`));

  // mono #544: session-transcript retention, at most hourly on this 60s tick, first
  // ~30s after startup. Opt-in via session.maintenance.transcriptRetention; a sweep
  // failure must never take the maintenance tick down.
  const transcriptRetention = createTranscriptRetentionRunner();
  const runTranscriptRetention = () => {
    try {
      transcriptRetention.maybeRun();
    } catch (err) {
      params.logHealth.error(`transcript retention failed: ${formatError(err)}`);
    }
  };
  // First pass shortly after start, off the startup path (the sweep is sync I/O).
  setTimeout(runTranscriptRetention, 30_000).unref?.();

  // Stored media is swept by age on this timer, whether or not anything else arrives: a
  // saved file is gone within MEDIA_TIMED_SWEEP_TTL_MS plus one tick of gateway uptime.
  // The first pass covers files a previous process left on disk. One sweep at a time: a
  // tick that finds the previous sweep still running is skipped. A sweep that has not
  // finished after MEDIA_SWEEP_STALL_MS is logged once and stops blocking the next one,
  // but at most MEDIA_SWEEP_MAX_UNSETTLED sweeps are ever left running: beyond that the
  // ticks are skipped until one settles.
  let mediaSweepStartedAt: number | null = null;
  let mediaSweepStallLogged = false;
  let mediaSweepRun = 0;
  let mediaSweepsUnsettled = 0;
  const runMediaSweep = () => {
    const now = Date.now();
    if (mediaSweepStartedAt !== null) {
      if (now < mediaSweepStartedAt) {
        // The clock stepped back: measure the stall from here, not from a future time.
        mediaSweepStartedAt = now;
      }
      if (now - mediaSweepStartedAt < MEDIA_SWEEP_STALL_MS) {
        return;
      }
      if (!mediaSweepStallLogged) {
        mediaSweepStallLogged = true;
        params.logHealth.error("media sweep failed: stalled");
      }
      if (mediaSweepsUnsettled >= MEDIA_SWEEP_MAX_UNSETTLED) {
        return;
      }
    }
    mediaSweepStartedAt = now;
    mediaSweepStallLogged = false;
    mediaSweepRun += 1;
    mediaSweepsUnsettled += 1;
    const run = mediaSweepRun;
    void cleanOldMedia(MEDIA_TIMED_SWEEP_TTL_MS, MEDIA_TIMED_SWEEP_DEPTH)
      .catch((err: unknown) => {
        // Class or code only: an fs error's message carries a path.
        const code = (err as { code?: unknown } | null)?.code;
        const label = typeof code === "string" ? code : err instanceof Error ? err.name : "error";
        params.logHealth.error(`media sweep failed: ${label}`);
      })
      .finally(() => {
        mediaSweepsUnsettled -= 1;
        // A stalled sweep that settles late must not clear a newer sweep's mark.
        if (run === mediaSweepRun) {
          mediaSweepStartedAt = null;
        }
      });
  };
  setTimeout(runMediaSweep, 30_000).unref?.();

  // dedupe cache cleanup
  const dedupeCleanup = setInterval(() => {
    runTranscriptRetention();
    runMediaSweep();
    const AGENT_RUN_SEQ_MAX = 10_000;
    const now = Date.now();
    for (const [k, v] of params.dedupe) {
      if (now - v.ts > DEDUPE_TTL_MS) {
        params.dedupe.delete(k);
      }
    }
    if (params.dedupe.size > DEDUPE_MAX) {
      const entries = [...params.dedupe.entries()].toSorted((a, b) => a[1].ts - b[1].ts);
      for (let i = 0; i < params.dedupe.size - DEDUPE_MAX; i++) {
        params.dedupe.delete(entries[i][0]);
      }
    }

    if (params.agentRunSeq.size > AGENT_RUN_SEQ_MAX) {
      const excess = params.agentRunSeq.size - AGENT_RUN_SEQ_MAX;
      let removed = 0;
      for (const runId of params.agentRunSeq.keys()) {
        params.agentRunSeq.delete(runId);
        removed += 1;
        if (removed >= excess) {
          break;
        }
      }
    }

    for (const [runId, entry] of params.chatAbortControllers) {
      if (now <= entry.expiresAtMs) {
        continue;
      }
      abortChatRunById(
        {
          chatAbortControllers: params.chatAbortControllers,
          chatRunBuffers: params.chatRunBuffers,
          chatDeltaSentAt: params.chatDeltaSentAt,
          chatAbortedRuns: params.chatRunState.abortedRuns,
          removeChatRun: params.removeChatRun,
          agentRunSeq: params.agentRunSeq,
          broadcast: params.broadcast,
          nodeSendToSession: params.nodeSendToSession,
        },
        { runId, sessionKey: entry.sessionKey, stopReason: "timeout" },
      );
    }

    const ABORTED_RUN_TTL_MS = 60 * 60_000;
    for (const [runId, abortedAt] of params.chatRunState.abortedRuns) {
      if (now - abortedAt <= ABORTED_RUN_TTL_MS) {
        continue;
      }
      params.chatRunState.abortedRuns.delete(runId);
      params.chatRunBuffers.delete(runId);
      params.chatDeltaSentAt.delete(runId);
    }
  }, 60_000);

  return { tickInterval, healthInterval, dedupeCleanup };
}
