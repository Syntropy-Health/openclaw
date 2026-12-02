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
import { normalizeProviderId, parseModelRef } from "../agents/model-selection.js";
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

/** A key whose value names a model: model, primary, fallbacks, imageModel, responseModel, ... */
const MODEL_KEY = /model|primary|fallbacks/i;
const NO_PROVIDER = "(no provider)";

/**
 * Every model reference written in the config, as the gateway would read it:
 * - a string under a model key (other strings with a slash are paths or ids);
 * - a key of a `models` map (agents.defaults.models lists models by key).
 * A string under a model key that names no provider is reported too: the gateway would
 * give it a code default, and then no file says where the content goes.
 */
function modelRefs(value: unknown, underModelKey = false, found: string[] = []): string[] {
  if (typeof value === "string") {
    if (underModelKey && value.trim()) {
      found.push(value.trim());
    }
  } else if (Array.isArray(value)) {
    for (const item of value) {
      modelRefs(item, underModelKey, found);
    }
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (key === "models" && item && typeof item === "object" && !Array.isArray(item)) {
        // A models map names its models by key; the values are settings (an alias, ...).
        found.push(...Object.keys(item).filter((name) => name.includes("/")));
        modelRefs(item, false, found);
      } else {
        modelRefs(item, underModelKey || MODEL_KEY.test(key), found);
      }
    }
  }
  return found;
}

/** The provider of a reference, normalised as the gateway does ("OpenAI" and "z.ai" count). */
function providerOf(ref: string): string {
  const slash = ref.indexOf("/");
  return slash > 0 ? normalizeProviderId(ref.slice(0, slash)) : NO_PROVIDER;
}

function undeclaredProviders(config: unknown, declared: readonly string[]): string[] {
  return [...new Set(modelRefs(config).map(providerOf))].filter(
    (provider) => !declared.includes(provider),
  );
}

function withDefaults(patch: Record<string, unknown>): unknown {
  return { ...raw, agents: { ...raw.agents, defaults: { ...raw.agents?.defaults, ...patch } } };
}

function withHighlightsModel(model: string | undefined): unknown {
  const highlights = model === undefined ? {} : { highlights: { model } };
  return {
    ...raw,
    plugins: {
      ...raw.plugins,
      entries: {
        ...raw.plugins?.entries,
        "memory-graphiti": { enabled: true, config: highlights },
      },
    },
  };
}

function highlightsModel(config: unknown): unknown {
  return (
    config as { plugins?: { entries?: Record<string, { config?: { highlights?: unknown } }> } }
  ).plugins?.entries?.["memory-graphiti"]?.config?.highlights;
}

/**
 * What this checks, and what it does not: the model references WRITTEN in openclaw.json.
 * A plugin's built-in default model is code, not config, and is not seen here.
 */
describe("committed deploy config: declared model providers", () => {
  const declared = (
    JSON.parse(
      readFileSync(new URL("../../declared-model-providers.json", import.meta.url), "utf8"),
    ) as { providers: string[] }
  ).providers;

  test("every model reference written in the config names a declared provider", () => {
    expect(modelRefs(raw)).toContain(primaryRef()); // control: the walk finds the default
    expect(undeclaredProviders(raw, declared)).toEqual([]);
  });

  test("the config points no provider at another endpoint", () => {
    // A models.providers entry can give a declared name a different address. None is
    // committed; one that is added must be reviewed as a declaration change.
    expect((raw as { models?: unknown }).models).toBeUndefined();
  });

  test("control: an undeclared provider is reported, however and wherever it is named", () => {
    const fallbacks = (...refs: string[]) =>
      withDefaults({ model: { primary: primaryRef(), fallbacks: refs } });
    expect(undeclaredProviders(fallbacks("openrouter/some-model"), declared)).toEqual([
      "openrouter",
    ]);
    expect(undeclaredProviders(fallbacks("OpenAI/gpt-5"), declared)).toEqual(["openai"]);
    expect(undeclaredProviders(fallbacks("  openai/gpt-5"), declared)).toEqual(["openai"]);
    expect(undeclaredProviders(fallbacks("z.ai/glm-5"), declared)).toEqual(["zai"]);
    expect(undeclaredProviders(fallbacks("gpt-5"), declared)).toEqual([NO_PROVIDER]);
    expect(undeclaredProviders(withDefaults({ imageModel: "openai/gpt-5" }), declared)).toEqual([
      "openai",
    ]);
    expect(
      undeclaredProviders(
        withDefaults({ models: { "openrouter/x": { alias: "fast" } } }),
        declared,
      ),
    ).toEqual(["openrouter"]);
    expect(undeclaredProviders(withHighlightsModel("openai/gpt-5"), declared)).toEqual(["openai"]);
    expect(undeclaredProviders(raw, [])).not.toEqual([]);
  });
});

describe("committed deploy config: every model it names", () => {
  test("resolves in the bundled catalog or by a forward-compat rule", () => {
    const refs = [...new Set(modelRefs(raw))];
    expect(refs.length).toBeGreaterThan(1); // the default and the highlights model
    for (const text of refs) {
      const ref = parseModelRef(text, "");
      expect(ref, text).not.toBeNull();
      const resolved = resolveModel(ref!.provider, ref!.model, agentDir, raw);
      expect(resolved.error, text).toBeUndefined();
      expect(["registry", "inline", "forward-compat"], text).toContain(resolved.source);
    }
  });

  test("the memory highlights model is set, and on the provider that summariser is pinned to", () => {
    // Without this line the summariser takes the default model, which is not Anthropic,
    // and refuses every run: the feature goes quiet with no error a user sees.
    const check = (config: unknown) => {
      const model = (highlightsModel(config) as { model?: unknown } | undefined)?.model;
      return typeof model === "string" && providerOf(model) === "anthropic";
    };
    expect(check(raw)).toBe(true);
    expect(check(withHighlightsModel(undefined))).toBe(false); // control: line removed
    expect(check(withHighlightsModel(primaryRef()))).toBe(false); // control: wrong provider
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
