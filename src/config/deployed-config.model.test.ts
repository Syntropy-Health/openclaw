/**
 * The model the committed deploy config (`openclaw.json`) names must be one the gateway
 * can resolve. A model id that the bundled catalog does not hold (and no forward-compat
 * rule covers) boots fine and then fails every turn with "Unknown model".
 *
 * This runs the gateway's own resolver against the real bundled catalog. It does not
 * call the provider: that the model answers is a live check, not a unit test.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { parseModelRef } from "../agents/model-selection.js";
import { resolveModel } from "../agents/pi-embedded-runner/model.js";
import type { OpenClawConfig } from "./config.js";

const raw = JSON.parse(
  readFileSync(new URL("../../openclaw.json", import.meta.url), "utf8"),
) as OpenClawConfig;
const agentDir = mkdtempSync(path.join(os.tmpdir(), "openclaw-deployed-model-"));

afterAll(() => rmSync(agentDir, { recursive: true, force: true }));

function primaryRef(): string {
  const model = raw.agents?.defaults?.model;
  const primary = typeof model === "string" ? model : model?.primary;
  expect(typeof primary).toBe("string");
  return primary as string;
}

/**
 * Every "provider/model" string in the config. A string counts only under a key that holds
 * a model (model, primary, fallbacks, imageModel, ...): other strings with a slash are
 * paths or ids.
 */
function modelRefs(value: unknown, underModelKey = false, found: string[] = []): string[] {
  if (typeof value === "string") {
    if (underModelKey && /^[a-z0-9-]+\/\S+$/.test(value)) {
      found.push(value);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      modelRefs(item, underModelKey, found);
    }
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      modelRefs(item, underModelKey || /model|primary|fallbacks/i.test(key), found);
    }
  }
  return found;
}

function undeclaredProviders(config: unknown, declared: readonly string[]): string[] {
  const providers = modelRefs(config).map((ref) => ref.slice(0, ref.indexOf("/")));
  return [...new Set(providers)].filter((provider) => !declared.includes(provider));
}

describe("committed deploy config: declared model providers", () => {
  const declared = (
    JSON.parse(
      readFileSync(new URL("../../declared-model-providers.json", import.meta.url), "utf8"),
    ) as { providers: string[] }
  ).providers;

  test("every provider the config names is on the declared list", () => {
    expect(modelRefs(raw)).toContain(primaryRef()); // control: the walk finds the default
    expect(undeclaredProviders(raw, declared)).toEqual([]);
  });

  test("control: a provider that is not declared is reported, wherever it is named", () => {
    const changed = {
      ...raw,
      agents: {
        ...raw.agents,
        defaults: {
          ...raw.agents?.defaults,
          model: { primary: primaryRef(), fallbacks: ["openrouter/some-model"] },
        },
      },
    };
    expect(undeclaredProviders(changed, declared)).toEqual(["openrouter"]);
    const plugin = {
      ...raw,
      plugins: {
        ...raw.plugins,
        entries: {
          ...raw.plugins?.entries,
          "memory-graphiti": { enabled: true, config: { highlights: { model: "openai/gpt-5" } } },
        },
      },
    };
    expect(undeclaredProviders(plugin, declared)).toEqual(["openai"]);
    expect(undeclaredProviders(raw, [])).not.toEqual([]);
  });
});

describe("committed deploy config: the default model", () => {
  test("names its provider, so no code default decides where a turn is sent", () => {
    expect(primaryRef()).toMatch(/^[a-z0-9-]+\/\S+$/);
  });

  test("resolves in the bundled catalog or by a forward-compat rule", () => {
    const ref = parseModelRef(primaryRef(), "");
    expect(ref).not.toBeNull();
    const resolved = resolveModel(ref!.provider, ref!.model, agentDir, raw);
    expect(resolved.error).toBeUndefined();
    expect(resolved.model?.provider).toBe(ref!.provider);
    expect(resolved.model?.id).toBe(ref!.model);
    // A model the agent cannot call tools on, or a synthesized stand-in, is not a default.
    expect(["registry", "inline", "forward-compat"]).toContain(resolved.source);
  });

  test("control: a model id on no list does not resolve", () => {
    const resolved = resolveModel("google-vertex", "gemini-0-not-a-model", agentDir, raw);
    expect(resolved.model).toBeUndefined();
    expect(resolved.error).toContain("Unknown model");
  });
});
