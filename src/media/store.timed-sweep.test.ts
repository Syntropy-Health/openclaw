/**
 * The sweep removes a saved file by its age alone, with no later save. It never follows a
 * symbolic link and it reaches the remote-attachment cache. That the gateway's timer runs
 * it against files a previous process left is in
 * src/gateway/server-maintenance.media-sweep-files.test.ts.
 */
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

  it("at the timed-sweep depth a file two levels down (the remote-attachment cache) is removed; deeper is not", async () => {
    const cache = path.join(store.getMediaDir(), "remote-cache", "some-session");
    const deeper = path.join(cache, "nested");
    await fs.mkdir(deeper, { recursive: true });
    const old = new Date(Date.now() - store.MEDIA_TIMED_SWEEP_TTL_MS - 5_000);
    const cached = path.join(cache, "attachment.jpg");
    const tooDeep = path.join(deeper, "attachment.jpg");
    for (const file of [cached, tooDeep]) {
      await fs.writeFile(file, "x", { mode: 0o600 });
      await fs.utimes(file, old, old);
    }
    await store.cleanOldMedia(store.MEDIA_TIMED_SWEEP_TTL_MS, store.MEDIA_TIMED_SWEEP_DEPTH);
    expect(fsSync.existsSync(cached)).toBe(false);
    // The stated depth: nothing in this repository writes below it.
    expect(fsSync.existsSync(tooDeep)).toBe(true);
    expect(fsSync.existsSync(cache)).toBe(true);
    await fs.rm(path.join(store.getMediaDir(), "remote-cache"), { recursive: true, force: true });
  });

  it("an empty directory is never removed, however old", async () => {
    const emptied = path.join(store.getMediaDir(), "emptied-by-the-sweep");
    const session = path.join(store.getMediaDir(), "remote-cache", "an-old-session");
    await fs.mkdir(emptied, { recursive: true });
    await fs.mkdir(session, { recursive: true });
    const old = new Date(Date.now() - store.MEDIA_TIMED_SWEEP_TTL_MS - 5_000);
    const onlyFile = path.join(emptied, "only-file.jpg");
    await fs.writeFile(onlyFile, "x", { mode: 0o600 });
    await fs.utimes(onlyFile, old, old);
    await fs.utimes(session, old, old);
    await store.cleanOldMedia(store.MEDIA_TIMED_SWEEP_TTL_MS, store.MEDIA_TIMED_SWEEP_DEPTH);
    expect(fsSync.existsSync(onlyFile)).toBe(false); // control: the sweep ran here
    await fs.utimes(emptied, old, old);
    await store.cleanOldMedia(store.MEDIA_TIMED_SWEEP_TTL_MS, store.MEDIA_TIMED_SWEEP_DEPTH);
    expect(fsSync.statSync(emptied).isDirectory()).toBe(true);
    expect(fsSync.statSync(session).isDirectory()).toBe(true);
    await fs.rm(emptied, { recursive: true, force: true });
    await fs.rm(path.join(store.getMediaDir(), "remote-cache"), { recursive: true, force: true });
  });

  it("a sweep on save keeps its old depth: the remote-attachment cache is not touched", async () => {
    const cache = path.join(store.getMediaDir(), "remote-cache", "some-session");
    await fs.mkdir(cache, { recursive: true });
    const old = new Date(Date.now() - store.MEDIA_TIMED_SWEEP_TTL_MS - 5_000);
    const cached = path.join(cache, "attachment.jpg");
    await fs.writeFile(cached, "x", { mode: 0o600 });
    await fs.utimes(cached, old, old);
    const oldInbound = await saveInbound(store.MEDIA_TIMED_SWEEP_TTL_MS + 5_000);
    const source = path.join(home, "to-save.txt");
    await fs.writeFile(source, "saved from a path");
    const saved = await store.saveMediaSource(source);
    expect(fsSync.existsSync(oldInbound)).toBe(false); // control: the save did sweep
    expect(fsSync.existsSync(cached)).toBe(true);
    // The default depth is the old one too.
    await store.cleanOldMedia(1);
    expect(fsSync.existsSync(cached)).toBe(true);
    await fs.rm(saved.path, { force: true });
    await fs.rm(path.join(store.getMediaDir(), "remote-cache"), { recursive: true, force: true });
  });

  it.skipIf(process.platform === "win32")(
    "a symbolic link is never followed: its target outside the store is untouched",
    async () => {
      // Under `home`, so afterAll removes it even when an assertion below fails.
      const outside = await fs.mkdtemp(path.join(home, "outside-the-store-"));
      const old = new Date(Date.now() - store.MEDIA_TIMED_SWEEP_TTL_MS - 5_000);
      const victim = path.join(outside, "not-media.txt");
      await fs.writeFile(victim, "keep me");
      await fs.utimes(victim, old, old);
      const mediaDir = await store.ensureMediaDir();
      const dirLink = path.join(mediaDir, "linked-dir");
      const fileLink = path.join(mediaDir, "linked-file");
      await fs.symlink(outside, dirLink);
      await fs.symlink(victim, fileLink);
      await store.cleanOldMedia(store.MEDIA_TIMED_SWEEP_TTL_MS, store.MEDIA_TIMED_SWEEP_DEPTH);
      expect(fsSync.existsSync(victim)).toBe(true);
      expect(fsSync.lstatSync(dirLink).isSymbolicLink()).toBe(true);
      expect(fsSync.lstatSync(fileLink).isSymbolicLink()).toBe(true);
      await fs.rm(dirLink, { force: true });
      await fs.rm(fileLink, { force: true });
      await fs.rm(outside, { recursive: true, force: true });
    },
  );

  it("the HTTP responses route does not use the media store (source check)", async () => {
    // SHAPE PIN: reads source text. It catches an import of the store into the route or into
    // its input-file helper; it cannot catch a call that reaches the store some other way.
    const here = path.dirname(fileURLToPath(import.meta.url));
    for (const file of ["../gateway/openresponses-http.ts", "./input-files.ts"]) {
      const source = await fs.readFile(path.join(here, file), "utf8");
      expect(source.includes("saveMediaBuffer"), file).toBe(false);
      expect(/from\s+"[^"]*media\/store\.js"|from\s+"\.\/store\.js"/.test(source), file).toBe(
        false,
      );
    }
  });
});
