import { describe, it, expect } from "vitest";
import { extractCost } from "../src/cost.js";

describe("extractCost", () => {
  it("uses OpenRouter usage.cost when present", () => {
    const r = { usage: { cost: 0.0042, prompt_tokens: 100, completion_tokens: 50 } };
    expect(extractCost(r, "any/model")).toEqual({
      costUsd: 0.0042,
      tokens: { input: 100, output: 50 },
    });
  });

  it("falls back to the price table when cost is absent", () => {
    const r = { usage: { prompt_tokens: 1000, completion_tokens: 1000 } };
    const out = extractCost(r, "openai/gpt-4.1-mini");
    expect(out.tokens).toEqual({ input: 1000, output: 1000 });
    expect(out.costUsd).toBeGreaterThan(0);
  });

  it("returns undefined cost for an unknown model with no usage.cost", () => {
    const r = { usage: { prompt_tokens: 10, completion_tokens: 10 } };
    expect(extractCost(r, "mystery/model").costUsd).toBeUndefined();
  });

  it("handles a missing usage object", () => {
    expect(extractCost({}, "any")).toEqual({ costUsd: undefined, tokens: undefined });
  });
});
