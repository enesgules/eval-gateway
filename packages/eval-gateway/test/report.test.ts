import { describe, it, expect } from "vitest";
import { summarize, formatReport } from "../src/report.js";
import type { Trace } from "../src/trace.js";

function mk(over: Partial<Trace["shadows"][number]>): Trace {
  return {
    id: Math.random().toString(36).slice(2),
    createdAt: 1,
    request: { primaryModel: "anthropic/claude-sonnet-4", messages: [] },
    primary: { model: "anthropic/claude-sonnet-4", latencyMs: 2800, costUsd: 0.1, content: "x" },
    shadows: [{ model: "z-ai/glm-4.5", latencyMs: 1600, costUsd: 0.026, jsonValid: true,
      judge: { verdict: "pass", score: 0.9, reasoning: "" }, ...over }],
  };
}

describe("summarize", () => {
  it("aggregates per candidate and recommends a cheaper+faster passing model", () => {
    const traces = [mk({}), mk({}), mk({ judge: { verdict: "fail", score: 0.1, reasoning: "" } })];
    const out = summarize(traces);
    expect(out.primaryModel).toBe("anthropic/claude-sonnet-4");
    const c = out.candidates[0];
    expect(c.model).toBe("z-ai/glm-4.5");
    expect(c.requests).toBe(3);
    expect(c.qualityPassRate).toBeCloseTo(2 / 3, 5);
    expect(c.avgLatencyPrimaryMs).toBe(2800);
    expect(c.avgLatencyShadowMs).toBe(1600);
  });

  it("recommends routing when pass rate is high and it is cheaper", () => {
    const traces = [mk({}), mk({}), mk({}), mk({})];
    const c = summarize(traces).candidates[0];
    expect(c.recommendation).toContain("Route traffic to z-ai/glm-4.5");
  });

  it("returns no candidates for empty input", () => {
    expect(summarize([]).candidates).toEqual([]);
  });

  it("falls back to jsonValid rate when no shadow results are judged", () => {
    const traces = [
      mk({ jsonValid: true, judge: undefined }),
      mk({ jsonValid: true, judge: undefined }),
      mk({ jsonValid: false, judge: undefined }),
    ];
    const c = summarize(traces).candidates[0];
    expect(c.qualityPassRate).toBeCloseTo(2 / 3, 5);
  });

  it("recommends keeping the primary model when quality is below threshold", () => {
    const traces = [
      mk({ judge: { verdict: "fail", score: 0.1, reasoning: "" } }),
      mk({ judge: { verdict: "fail", score: 0.1, reasoning: "" } }),
      mk({ judge: { verdict: "fail", score: 0.1, reasoning: "" } }),
      mk({ judge: { verdict: "fail", score: 0.1, reasoning: "" } }),
    ];
    const c = summarize(traces).candidates[0];
    expect(c.recommendation).toBe("Keep the primary model (quality below threshold).");
  });

  it("recommends keeping the primary model when the shadow has no cost or latency win", () => {
    const traces = [
      mk({ latencyMs: 3000, costUsd: 0.2 }),
      mk({ latencyMs: 3000, costUsd: 0.2 }),
      mk({ latencyMs: 3000, costUsd: 0.2 }),
      mk({ latencyMs: 3000, costUsd: 0.2 }),
    ];
    const c = summarize(traces).candidates[0];
    expect(c.qualityPassRate).toBeCloseTo(1, 5);
    expect(c.recommendation).toBe("Keep the primary model (no cost or latency win).");
  });
});

describe("formatReport", () => {
  it("renders the primary and candidate lines", () => {
    const text = formatReport(summarize([mk({}), mk({}), mk({}), mk({})]));
    expect(text).toContain("Primary model: anthropic/claude-sonnet-4");
    expect(text).toContain("Candidate: z-ai/glm-4.5");
    expect(text).toContain("Requests evaluated: 4");
  });
});
