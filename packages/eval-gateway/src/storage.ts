import { Redis } from "@upstash/redis";
import type { Trace } from "./trace.js";

const EX = 259200; // 72h
const INDEX = "evalgw:index";
const traceKey = (id: string) => `evalgw:trace:${id}`;

export type RedisLike = {
  set(k: string, v: unknown, o?: { ex?: number }): Promise<unknown>;
  zadd(k: string, m: { score: number; member: string }): Promise<unknown>;
  expire(k: string, s: number): Promise<unknown>;
  zrange(k: string, a: number, b: number, o?: { rev?: boolean }): Promise<string[]>;
  mget<T = unknown>(...keys: string[]): Promise<(T | null)[]>;
};

export class TraceStore {
  constructor(private redis: RedisLike) {}

  async writeTrace(t: Trace): Promise<void> {
    await this.redis.set(traceKey(t.id), t, { ex: EX });
    await this.redis.zadd(INDEX, { score: t.createdAt, member: t.id });
    await this.redis.expire(INDEX, EX);
  }

  async readTraces(limit = 500): Promise<Trace[]> {
    const ids = await this.redis.zrange(INDEX, 0, limit - 1, { rev: true });
    if (ids.length === 0) return [];
    const rows = await this.redis.mget<Trace>(...ids.map(traceKey));
    return rows.filter((r): r is Trace => r != null);
  }
}

export function createStore(opts?: { url?: string; token?: string }): TraceStore {
  const redis =
    opts?.url && opts?.token
      ? new Redis({ url: opts.url, token: opts.token })
      : Redis.fromEnv();
  return new TraceStore(redis as unknown as RedisLike);
}
