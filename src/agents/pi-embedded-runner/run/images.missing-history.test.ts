/**
 * An image an earlier message refers to can be gone from disk (stored media is removed by
 * age). The turn must not proceed as if there had been no image: the message gets a note
 * the model reads.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MISSING_HISTORY_IMAGE_NOTE, noteMissingHistoryImages } from "./attempt.js";
import { detectAndLoadPromptImages } from "./images.js";

describe("an earlier image that is no longer on disk", () => {
  let dir = "";

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-missing-image-"));
  });
  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  const vision = { input: ["text", "image"] };

  it("is reported by the index of the message that refers to it", async () => {
    const gone = path.join(dir, "gone.jpg");
    const result = await detectAndLoadPromptImages({
      prompt: "what was in the first photo?",
      workspaceDir: dir,
      model: vision,
      historyMessages: [
        { role: "assistant", content: "hello" },
        { role: "user", content: `look at this [media attached: ${gone} (image/jpeg)]` },
      ],
    });
    expect(result.missingHistoryImageIndexes).toEqual([1]);
    expect(result.historyImagesByIndex.size).toBe(0);
  });

  it("a file that is still there but cannot be used as an image is not reported as gone", async () => {
    const notAnImage = path.join(dir, "still-here.jpg");
    await fs.writeFile(notAnImage, "this is text, not an image");
    const result = await detectAndLoadPromptImages({
      prompt: "and this one?",
      workspaceDir: dir,
      model: vision,
      historyMessages: [
        { role: "user", content: `see [media attached: ${notAnImage} (image/jpeg)]` },
      ],
    });
    expect(result.missingHistoryImageIndexes).toEqual([]);
  });

  it("a missing image in the CURRENT prompt is not a history image", async () => {
    const result = await detectAndLoadPromptImages({
      prompt: `compare [media attached: ${path.join(dir, "never-there.jpg")} (image/jpeg)]`,
      workspaceDir: dir,
      model: vision,
      historyMessages: [],
    });
    expect(result.missingHistoryImageIndexes).toEqual([]);
  });

  it("nothing is reported when no history image is referenced", async () => {
    const result = await detectAndLoadPromptImages({
      prompt: "hello",
      workspaceDir: dir,
      model: vision,
      historyMessages: [{ role: "user", content: "no attachment here" }],
    });
    expect(result.missingHistoryImageIndexes).toEqual([]);
  });
});

describe("noteMissingHistoryImages", () => {
  const user = (content: unknown) => ({ role: "user", content }) as unknown as AgentMessage;

  it("adds the note once to a string message, and not again on a later turn", () => {
    const messages = [user("look at this [media attached: /x/gone.jpg (image/jpeg)]")];
    expect(noteMissingHistoryImages(messages, [0])).toBe(true);
    const content = (messages[0] as { content: unknown }).content as Array<{ text?: string }>;
    expect(content).toHaveLength(2);
    expect(content[0].text).toContain("media attached");
    expect(content[1]).toEqual({ type: "text", text: MISSING_HISTORY_IMAGE_NOTE });
    expect(noteMissingHistoryImages(messages, [0])).toBe(false); // second turn: unchanged
    expect((messages[0] as { content: unknown[] }).content).toHaveLength(2);
  });

  it("adds the note to an array message and leaves its other parts alone", () => {
    const messages = [user([{ type: "text", text: "see [media attached: /x/gone.jpg]" }])];
    expect(noteMissingHistoryImages(messages, [0])).toBe(true);
    const content = (messages[0] as { content: Array<{ text?: string }> }).content;
    expect(content.map((part) => part.text)).toEqual([
      "see [media attached: /x/gone.jpg]",
      MISSING_HISTORY_IMAGE_NOTE,
    ]);
  });

  it("touches only user messages at the given indexes, and ignores an index out of range", () => {
    const assistant = { role: "assistant", content: "hi" } as unknown as AgentMessage;
    const messages = [assistant, user("first"), user("second")];
    expect(noteMissingHistoryImages(messages, [0, 2, 9, -1])).toBe(true);
    expect((messages[0] as { content: unknown }).content).toBe("hi");
    expect((messages[1] as { content: unknown }).content).toBe("first");
    expect((messages[2] as { content: unknown[] }).content).toHaveLength(2);
  });

  it("says the image is no longer available and carries no path", () => {
    expect(MISSING_HISTORY_IMAGE_NOTE).toContain("no longer available");
    expect(MISSING_HISTORY_IMAGE_NOTE).not.toMatch(/[\\/]/);
  });

  it("does nothing for an empty list", () => {
    const messages = [user("x")];
    expect(noteMissingHistoryImages(messages, [])).toBe(false);
    expect((messages[0] as { content: unknown }).content).toBe("x");
  });
});
