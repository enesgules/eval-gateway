import { describe, it, expect } from "vitest";
import type { Trace } from "../src/trace.js";

describe("Trace type", () => {
  it("accepts a fully-formed trace object", () => {
    const t: Trace = {
      id: "abc",
      createdAt: 1,
      request: { primaryModel: "p", messages: [{ role: "user", content: "hi" }] },
      primary: { model: "p", latencyMs: 10, content: "ok", jsonValid: false },
      shadows: [
        { model: "s", latencyMs: 5, content: "ok", jsonValid: false,
          judge: { verdict: "pass", score: 0.9, reasoning: "good" } },
        { model: "s2", error: "boom" },
      ],
    };
    expect(t.shadows).toHaveLength(2);
    expect(t.shadows[1].error).toBe("boom");
  });
});
