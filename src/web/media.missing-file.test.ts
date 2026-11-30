/**
 * Sending a local file that is no longer on disk (stored media is removed by age) fails
 * with a plain message, not a raw file-system error.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadWebMedia, MediaFileUnavailableError } from "./media.js";

describe("loading a local media file that is gone", () => {
  let dir = "";

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-media-gone-"));
  });
  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  it("fails with a plain message that holds neither the path nor the fs code", async () => {
    const gone = path.join(dir, "photo-of-a-person.jpg");
    const run = loadWebMedia(gone, { localRoots: [dir] });
    await expect(run).rejects.toBeInstanceOf(MediaFileUnavailableError);
    const message = await run.then(
      () => "",
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    expect(message).toContain("no longer available");
    expect(message).not.toContain("photo-of-a-person");
    expect(message).not.toContain(dir);
    expect(message).not.toContain("ENOENT");
  });

  it("control: a file that is there loads", async () => {
    const here = path.join(dir, "note.txt");
    await fs.writeFile(here, "hello");
    const media = await loadWebMedia(here, { localRoots: [dir] });
    expect(media.buffer.toString("utf8")).toBe("hello");
  });

  it("another read failure is not reported as a removed file", async () => {
    const aDirectory = path.join(dir, "a-directory.jpg");
    await fs.mkdir(aDirectory);
    const run = loadWebMedia(aDirectory, { localRoots: [dir] });
    await expect(run).rejects.toThrow();
    await expect(run).rejects.not.toBeInstanceOf(MediaFileUnavailableError);
  });
});
