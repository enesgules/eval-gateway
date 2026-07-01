import { describe, it, expect } from "vitest";
import { runJudge } from "../src/evals/llmJudge.js";

function fakeClient(content: string) {
  return { chat: { completions: { create: async () => ({ choices: [{ message: { content } }] }) } } };
}

describe("runJudge", () => {
  it("parses a strict-JSON verdict", async () => {
    const client = fakeClient('{"verdict":"pass","score":0.8,"reasoning":"ok"}');
    const out = await runJudge({
      client, judgeModel: "openai/gpt-4.1-mini",
      criteria: "be good", primaryContent: "a", shadowContent: "b",
    });
    expect(out).toEqual({ verdict: "pass", score: 0.8, reasoning: "ok" });
  });

  it("extracts JSON even when wrapped in prose/fences", async () => {
    const client = fakeClient('Here:\n```json\n{"verdict":"fail","score":0.2,"reasoning":"no"}\n```');
    const out = await runJudge({
      client, judgeModel: "m", criteria: "c", primaryContent: "a", shadowContent: "b",
    });
    expect(out?.verdict).toBe("fail");
  });

  it("returns undefined on unparseable output", async () => {
    const client = fakeClient("I cannot comply.");
    const out = await runJudge({
      client, judgeModel: "m", criteria: "c", primaryContent: "a", shadowContent: "b",
    });
    expect(out).toBeUndefined();
  });

  it("returns undefined when the client throws", async () => {
    const client = { chat: { completions: { create: async () => { throw new Error("boom"); } } } };
    const out = await runJudge({
      client, judgeModel: "m", criteria: "c", primaryContent: "a", shadowContent: "b",
    });
    expect(out).toBeUndefined();
  });
});
