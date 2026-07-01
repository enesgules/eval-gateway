import { describe, it, expect, vi } from "vitest";
import { buildGateway, type TraceSink } from "../src/gateway.js";
import type { Trace } from "../src/trace.js";

function collectingSink() {
  const traces: Trace[] = [];
  const sink: TraceSink = { writeTrace: async (t) => { traces.push(t); } };
  return { sink, traces };
}

function clientReturning(byModel: Record<string, any>, spy?: (model: string) => void) {
  return {
    chat: {
      completions: {
        create: async (params: any) => {
          spy?.(params.model);
          const r = byModel[params.model];
          if (r instanceof Error) throw r;
          return r;
        },
      },
    },
  };
}

const resp = (content: string) => ({ choices: [{ message: { content } }], usage: { cost: 0.01, prompt_tokens: 5, completion_tokens: 5 } });

describe("buildGateway", () => {
  it("returns the primary response before any shadow call runs", async () => {
    const order: string[] = [];
    const client = clientReturning(
      { "prim": resp("PRIMARY"), "shadowA": resp("A") },
      (m) => order.push(m),
    );
    const { sink } = collectingSink();
    const gw = buildGateway(client, { primary: "prim", shadows: ["shadowA"] }, sink);
    const out = await gw.chat.completions.create({ model: "primary", messages: [] });
    expect(out.choices[0].message.content).toBe("PRIMARY");
    expect(order[0]).toBe("prim"); // primary called first
    await gw.flush();
    expect(order).toContain("shadowA");
  });

  it("writes a trace with primary + shadow evals after flush", async () => {
    const client = clientReturning({ "prim": resp("PRIMARY"), "shadowA": resp('{"ok":1}') });
    const { sink, traces } = collectingSink();
    const gw = buildGateway(client, {
      primary: "prim", shadows: ["shadowA"],
    }, sink, { genId: () => "fixed", now: () => 42 });
    await gw.chat.completions.create({ model: "primary", messages: [{ role: "user", content: "hi" }] });
    await gw.flush();
    expect(traces).toHaveLength(1);
    const t = traces[0];
    expect(t.id).toBe("fixed");
    expect(t.primary.content).toBe("PRIMARY");
    expect(t.shadows[0].model).toBe("shadowA");
    expect(t.shadows[0].jsonValid).toBe(true);
    expect(t.primary.jsonValid).toBe(false);
  });

  it("never rejects the caller when a shadow call throws, and records the error", async () => {
    const client = clientReturning({ "prim": resp("PRIMARY"), "bad": new Error("shadow boom") });
    const { sink, traces } = collectingSink();
    const onError = vi.fn();
    const gw = buildGateway(client, { primary: "prim", shadows: ["bad"], onError }, sink);
    const out = await gw.chat.completions.create({ model: "primary", messages: [] });
    expect(out.choices[0].message.content).toBe("PRIMARY");
    await gw.flush();
    expect(traces[0].shadows[0].error).toContain("shadow boom");
  });

  it("propagates a primary failure to the caller (production error is real)", async () => {
    const client = clientReturning({ "prim": new Error("primary down") });
    const { sink } = collectingSink();
    const gw = buildGateway(client, { primary: "prim", shadows: [] }, sink);
    await expect(gw.chat.completions.create({ model: "primary", messages: [] }))
      .rejects.toThrow("primary down");
  });

  it("passes stream:true straight through and skips mirroring", async () => {
    const order: string[] = [];
    const client = clientReturning({ "prim": resp("PRIMARY"), "shadowA": resp("A") }, (m) => order.push(m));
    const { sink, traces } = collectingSink();
    const gw = buildGateway(client, { primary: "prim", shadows: ["shadowA"] }, sink);
    await gw.chat.completions.create({ model: "primary", messages: [], stream: true });
    await gw.flush();
    expect(order).toEqual(["prim"]);
    expect(traces).toHaveLength(0);
  });

  it("a throwing onError on the stream path does not reject the caller", async () => {
    const client = clientReturning({ "prim": resp("PRIMARY") });
    const { sink } = collectingSink();
    const onError = () => { throw new Error("onError boom"); };
    const gw = buildGateway(client, { primary: "prim", shadows: [], onError }, sink);
    const out = await gw.chat.completions.create({ model: "primary", messages: [], stream: true });
    expect(out.choices[0].message.content).toBe("PRIMARY");
  });

  it("a throwing onError during a failed mirror does not escape, and flush stays safe", async () => {
    const client = clientReturning({ "prim": resp("PRIMARY") });
    const sink: TraceSink = { writeTrace: async () => { throw new Error("sink boom"); } };
    const onError = () => { throw new Error("onError boom"); };
    const gw = buildGateway(client, { primary: "prim", shadows: [], onError }, sink);
    const out = await gw.chat.completions.create({ model: "primary", messages: [] });
    expect(out.choices[0].message.content).toBe("PRIMARY");
    await expect(gw.flush()).resolves.toBeUndefined();
  });
});
