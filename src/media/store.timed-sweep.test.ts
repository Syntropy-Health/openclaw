/**
 * The timed sweep removes a saved file by its age alone. It needs no later save, and it
 * holds nothing in memory, so a restarted process sweeps what the previous one wrote.
 */
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { captureEnv } from "../test-utils/env.js";

describe("media store timed sweep", () => {
  let store: typeof import("./store.js");
  let home = "";
  let envSnapshot: ReturnType<typeof captureEnv>;

  beforeAll(async () => {
    envSnapshot = captureEnv(["HOME", "USERPROFILE", "OPENCLAW_STATE_DIR"]);
    home = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-media-sweep-"));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.OPENCLAW_STATE_DIR = path.join(home, ".openclaw");
    await fs.mkdir(path.join(home, ".openclaw"), { recursive: true });
    store = await import("./store.js");
  });

  afterAll(async () => {
    envSnapshot.restore();
    await fs.rm(home, { recursive: true, force: true }).catch(() => {});
  });

  async function saveInbound(ageMs: number): Promise<string> {
    const saved = await store.saveMediaBuffer(Buffer.from("not a real image"), "image/jpeg");
    const when = new Date(Date.now() - ageMs);
    await fs.utimes(saved.path, when, when);
    return saved.path;
  }

  it("the timed-sweep age is longer than the store's short default", () => {
    expect(store.MEDIA_TIMED_SWEEP_TTL_MS).toBe(30 * 60_000);
  });

  it("an inbound file older than the timed-sweep age is removed, with no later save", async () => {
    const old = await saveInbound(store.MEDIA_TIMED_SWEEP_TTL_MS + 5_000);
    const fresh = await saveInbound(store.MEDIA_TIMED_SWEEP_TTL_MS - 60_000);
    expect(fsSync.existsSync(old)).toBe(true); // control: saving does not sweep
    await store.cleanOldMedia(store.MEDIA_TIMED_SWEEP_TTL_MS);
    expect(fsSync.existsSync(old)).toBe(false);
    expect(fsSync.existsSync(fresh)).toBe(true); // control: a file inside the age is kept
    await fs.rm(fresh, { force: true });
  });

  it("a file written before a restart is swept by its age on disk", async () => {
    // Stand-in for the previous process: the file is on disk and nothing in memory knows it.
    const dir = path.join(store.getMediaDir(), "inbound");
    await fs.mkdir(dir, { recursive: true });
    const leftover = path.join(dir, "left-by-the-previous-process.jpg");
    await fs.writeFile(leftover, "x", { mode: 0o600 });
    const when = new Date(Date.now() - store.MEDIA_TIMED_SWEEP_TTL_MS - 5_000);
    await fs.utimes(leftover, when, when);
    await store.cleanOldMedia(store.MEDIA_TIMED_SWEEP_TTL_MS);
    expect(fsSync.existsSync(leftover)).toBe(false);
  });

  it("the HTTP responses route does not use the media store (source check)", async () => {
    // SHAPE PIN: reads source text. It catches an import of the store into the route or into
    // its input-file helper; it cannot catch a call that reaches the store some other way.
    const here = path.dirname(new URL(import.meta.url).pathname);
    for (const file of ["../gateway/openresponses-http.ts", "./input-files.ts"]) {
      const source = await fs.readFile(path.join(here, file), "utf8");
      expect(source.includes("saveMediaBuffer"), file).toBe(false);
      expect(/from\s+"[^"]*media\/store\.js"|from\s+"\.\/store\.js"/.test(source), file).toBe(
        false,
      );
    }
  });
});
