import { describe, it, expect } from "vitest";
import { TraceStore, type RedisLike } from "../src/storage.js";
import type { Trace } from "../src/trace.js";

function fakeRedis(): RedisLike & { store: Map<string, unknown>; z: { score: number; member: string }[] } {
  const store = new Map<string, unknown>();
  const z: { score: number; member: string }[] = [];
  return {
    store, z,
    async set(k, v) { store.set(k, v); return "OK"; },
    async zadd(k, m) { z.push(m); return 1; },
    async expire() { return 1; },
    async zrange(_k, a, b, o) {
      const sorted = [...z].sort((x, y) => (o?.rev ? y.score - x.score : x.score - y.score));
      return sorted.slice(a, b === -1 ? undefined : b + 1).map((m) => m.member);
    },
    async mget<T>(...keys: string[]) { return keys.map((k) => (store.has(k) ? (store.get(k) as T) : null)); },
  };
}

function trace(id: string, createdAt: number): Trace {
  return {
    id, createdAt,
    request: { primaryModel: "p", messages: [] },
    primary: { model: "p", latencyMs: 1, content: "x" },
    shadows: [],
  };
}

describe("TraceStore", () => {
  it("round-trips traces newest-first", async () => {
    const redis = fakeRedis();
    const store = new TraceStore(redis);
    await store.writeTrace(trace("a", 100));
    await store.writeTrace(trace("b", 200));
    const out = await store.readTraces();
    expect(out.map((t) => t.id)).toEqual(["b", "a"]);
    expect(redis.store.get("evalgw:trace:a")).toBeDefined();
  });

  it("drops index entries whose trace keys expired", async () => {
    const redis = fakeRedis();
    const store = new TraceStore(redis);
    await store.writeTrace(trace("a", 100));
    redis.store.delete("evalgw:trace:a"); // simulate TTL expiry
    const out = await store.readTraces();
    expect(out).toEqual([]);
  });
});
