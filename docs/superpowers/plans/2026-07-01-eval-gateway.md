# Eval Gateway Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build an SDK-first LLM traffic layer that wraps an OpenAI-compatible OpenRouter client, mirrors each request to shadow models in the background, evaluates them, stores traces in Upstash Redis, and reports via CLI + a Next.js dashboard.

**Architecture:** A pnpm monorepo. `packages/eval-gateway` holds the SDK (`createEvalGateway`) plus a CLI; the wrapper returns the primary response synchronously and fires a detached, never-throwing background job that calls shadow models, runs pure eval functions, assembles a `Trace`, and writes it to Redis. `apps/dashboard` is a Next.js App Router app that reads the same Redis and renders summary cards, a request table, and a per-trace comparison view. The `Trace` type and the Redis read/aggregation helpers are the shared contract.

**Tech Stack:** TypeScript (ESM, Node 20+), `@upstash/redis`, Vitest, tsup, tsx, Next.js (App Router, React 18), pnpm workspaces. The user's `openai` client is a peer dependency — never imported directly at runtime (typed structurally as `OpenAILike`).

## Global Constraints

- **Node 20+** (uses built-in `crypto.randomUUID()`; no `uuid` dependency).
- **ESM everywhere** — `"type": "module"` in `packages/eval-gateway`.
- **The `openai` package is a peer dependency** — never `import from "openai"` in runtime code. Model the client structurally as `OpenAILike`.
- **Shadow work must never throw into the caller and never block the primary response.** The caller's `await create(...)` resolves as soon as the primary call resolves.
- **Cost source:** OpenRouter `response.usage.cost`; fall back to a token×price estimate only when absent.
- **Redis TTL constant:** `EX = 259200` (72h). Keys: `evalgw:trace:{id}`, index sorted set `evalgw:index`.
- **Model resolution:** `params.model === "primary"` → `config.primary`; any other value is used verbatim as that call's primary.
- **Package name:** `eval-gateway`. **CLI bin name:** `eval-gateway`.
- Dev credentials live in `.env` (already created, gitignored). Ephemeral Upstash Redis endpoint `https://concise-ghost-76791.upstash.io` (expires 2026-07-04).

---

### Task 1: Monorepo + SDK package scaffold

**Files:**
- Create: `pnpm-workspace.yaml`
- Create: `package.json` (root)
- Create: `packages/eval-gateway/package.json`
- Create: `packages/eval-gateway/tsconfig.json`
- Create: `packages/eval-gateway/tsup.config.ts`
- Create: `packages/eval-gateway/vitest.config.ts`
- Create: `packages/eval-gateway/src/index.ts`
- Test: `packages/eval-gateway/test/smoke.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: a working `pnpm test` / `pnpm build` toolchain in `packages/eval-gateway`.

- [ ] **Step 1: Write the failing test**

`packages/eval-gateway/test/smoke.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { VERSION } from "../src/index.js";

describe("package smoke", () => {
  it("exposes a version string", () => {
    expect(typeof VERSION).toBe("string");
  });
});
```

- [ ] **Step 2: Create the workspace + package files**

`pnpm-workspace.yaml`:

```yaml
packages:
  - "packages/*"
  - "apps/*"
```

Root `package.json`:

```json
{
  "name": "eval-gateway-monorepo",
  "private": true,
  "packageManager": "pnpm@9.0.0"
}
```

`packages/eval-gateway/package.json`:

```json
{
  "name": "eval-gateway",
  "version": "0.1.0",
  "type": "module",
  "main": "./dist/index.js",
  "module": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": {
    ".": { "import": "./dist/index.js", "types": "./dist/index.d.ts" }
  },
  "bin": { "eval-gateway": "./dist/cli.js" },
  "files": ["dist"],
  "scripts": {
    "build": "tsup",
    "test": "vitest run",
    "test:watch": "vitest",
    "cli": "tsx src/cli.ts"
  },
  "dependencies": {
    "@upstash/redis": "^1.34.0",
    "dotenv": "^16.4.0"
  },
  "peerDependencies": {
    "openai": ">=4"
  },
  "peerDependenciesMeta": {
    "openai": { "optional": true }
  },
  "devDependencies": {
    "@types/node": "^20.11.0",
    "tsup": "^8.0.0",
    "tsx": "^4.7.0",
    "typescript": "^5.4.0",
    "vitest": "^1.4.0"
  }
}
```

`packages/eval-gateway/tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "lib": ["ES2022"],
    "strict": true,
    "declaration": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "types": ["node"],
    "outDir": "dist"
  },
  "include": ["src"]
}
```

`packages/eval-gateway/tsup.config.ts`:

```ts
import { defineConfig } from "tsup";

export default defineConfig({
  entry: { index: "src/index.ts", cli: "src/cli.ts" },
  format: ["esm"],
  dts: true,
  clean: true,
  target: "node20",
});
```

`packages/eval-gateway/vitest.config.ts`:

```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { environment: "node", include: ["test/**/*.test.ts"] },
});
```

`packages/eval-gateway/src/index.ts`:

```ts
export const VERSION = "0.1.0";
```

- [ ] **Step 3: Install dependencies**

Run: `pnpm install`
Expected: installs without error; creates `pnpm-lock.yaml`.

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm --filter eval-gateway test`
Expected: PASS, 1 test.

- [ ] **Step 5: Commit**

```bash
git add pnpm-workspace.yaml package.json pnpm-lock.yaml packages/eval-gateway
git commit -m "chore: scaffold pnpm monorepo and eval-gateway package"
```

---

### Task 2: Trace types (the shared contract)

**Files:**
- Create: `packages/eval-gateway/src/trace.ts`
- Test: `packages/eval-gateway/test/trace.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `type Judge = { verdict: "pass" | "fail"; score: number; reasoning: string }`
  - `type Tokens = { input: number; output: number }`
  - `type PrimaryResult = { model: string; latencyMs: number; costUsd?: number; tokens?: Tokens; content: string; jsonValid?: boolean }`
  - `type ShadowResult = { model: string; latencyMs?: number; costUsd?: number; tokens?: Tokens; content?: string; jsonValid?: boolean; judge?: Judge; error?: string }`
  - `type Trace = { id: string; createdAt: number; request: { primaryModel: string; messages: unknown[]; metadata?: Record<string, unknown> }; primary: PrimaryResult; shadows: ShadowResult[] }`

- [ ] **Step 1: Write the failing test**

`packages/eval-gateway/test/trace.test.ts`:

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter eval-gateway test trace`
Expected: FAIL — cannot find module `../src/trace.js`.

- [ ] **Step 3: Write the implementation**

`packages/eval-gateway/src/trace.ts`:

```ts
export type Judge = { verdict: "pass" | "fail"; score: number; reasoning: string };
export type Tokens = { input: number; output: number };

export type PrimaryResult = {
  model: string;
  latencyMs: number;
  costUsd?: number;
  tokens?: Tokens;
  content: string;
  jsonValid?: boolean;
};

export type ShadowResult = {
  model: string;
  latencyMs?: number;
  costUsd?: number;
  tokens?: Tokens;
  content?: string;
  jsonValid?: boolean;
  judge?: Judge;
  error?: string;
};

export type Trace = {
  id: string;
  createdAt: number;
  request: {
    primaryModel: string;
    messages: unknown[];
    metadata?: Record<string, unknown>;
  };
  primary: PrimaryResult;
  shadows: ShadowResult[];
};
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter eval-gateway test trace`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/eval-gateway/src/trace.ts packages/eval-gateway/test/trace.test.ts
git commit -m "feat: add Trace shared contract types"
```

---

### Task 3: Cost extraction

**Files:**
- Create: `packages/eval-gateway/src/cost.ts`
- Test: `packages/eval-gateway/test/cost.test.ts`

**Interfaces:**
- Consumes: `Tokens` from `trace.ts`.
- Produces: `extractCost(response: any, model: string): { costUsd?: number; tokens?: Tokens }`
  - Reads `response.usage.cost` when present (number). Reads token counts from `response.usage.prompt_tokens` / `completion_tokens`.
  - When `usage.cost` is absent but tokens exist, estimates from `PRICES[model]` (per-1K USD); returns `costUsd: undefined` if the model is unknown.

- [ ] **Step 1: Write the failing test**

`packages/eval-gateway/test/cost.test.ts`:

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter eval-gateway test cost`
Expected: FAIL — cannot find `../src/cost.js`.

- [ ] **Step 3: Write the implementation**

`packages/eval-gateway/src/cost.ts`:

```ts
import type { Tokens } from "./trace.js";

// Approximate fallback prices, USD per 1K tokens: [input, output].
// Only used when OpenRouter does not return usage.cost.
const PRICES: Record<string, [number, number]> = {
  "anthropic/claude-sonnet-4": [0.003, 0.015],
  "openai/gpt-4.1-mini": [0.0004, 0.0016],
  "z-ai/glm-4.5": [0.0002, 0.0011],
};

export function extractCost(
  response: any,
  model: string,
): { costUsd?: number; tokens?: Tokens } {
  const usage = response?.usage;
  if (!usage) return { costUsd: undefined, tokens: undefined };

  const tokens: Tokens = {
    input: usage.prompt_tokens ?? 0,
    output: usage.completion_tokens ?? 0,
  };

  if (typeof usage.cost === "number") {
    return { costUsd: usage.cost, tokens };
  }

  const price = PRICES[model];
  if (!price) return { costUsd: undefined, tokens };

  const costUsd = (tokens.input / 1000) * price[0] + (tokens.output / 1000) * price[1];
  return { costUsd, tokens };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter eval-gateway test cost`
Expected: PASS, 4 tests.

- [ ] **Step 5: Commit**

```bash
git add packages/eval-gateway/src/cost.ts packages/eval-gateway/test/cost.test.ts
git commit -m "feat: add cost extraction with OpenRouter usage.cost + token fallback"
```

---

### Task 4: JSON validity + content extraction evals

**Files:**
- Create: `packages/eval-gateway/src/evals/jsonValidity.ts`
- Test: `packages/eval-gateway/test/jsonValidity.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `isJsonValid(content: string): boolean` — true iff `content` parses as JSON.
  - `contentOf(response: any): string` — returns `response.choices[0].message.content ?? ""`.

- [ ] **Step 1: Write the failing test**

`packages/eval-gateway/test/jsonValidity.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { isJsonValid, contentOf } from "../src/evals/jsonValidity.js";

describe("isJsonValid", () => {
  it("returns true for a JSON object", () => {
    expect(isJsonValid('{"a":1}')).toBe(true);
  });
  it("returns false for prose", () => {
    expect(isJsonValid("hello there")).toBe(false);
  });
  it("returns false for empty string", () => {
    expect(isJsonValid("")).toBe(false);
  });
});

describe("contentOf", () => {
  it("reads the first choice message content", () => {
    expect(contentOf({ choices: [{ message: { content: "hi" } }] })).toBe("hi");
  });
  it("returns empty string when missing", () => {
    expect(contentOf({})).toBe("");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter eval-gateway test jsonValidity`
Expected: FAIL — module not found.

- [ ] **Step 3: Write the implementation**

`packages/eval-gateway/src/evals/jsonValidity.ts`:

```ts
export function isJsonValid(content: string): boolean {
  if (!content || content.trim() === "") return false;
  try {
    JSON.parse(content);
    return true;
  } catch {
    return false;
  }
}

export function contentOf(response: any): string {
  return response?.choices?.[0]?.message?.content ?? "";
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter eval-gateway test jsonValidity`
Expected: PASS, 5 tests.

- [ ] **Step 5: Commit**

```bash
git add packages/eval-gateway/src/evals/jsonValidity.ts packages/eval-gateway/test/jsonValidity.test.ts
git commit -m "feat: add jsonValidity and content extraction evals"
```

---

### Task 5: Timed-call helper

**Files:**
- Create: `packages/eval-gateway/src/evals/latency.ts`
- Test: `packages/eval-gateway/test/latency.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: `time<T>(fn: () => Promise<T>, now?: () => number): Promise<{ ms: number; value: T }>` — awaits `fn`, returns elapsed ms (from injectable `now`, default `Date.now`) and the resolved value.

- [ ] **Step 1: Write the failing test**

`packages/eval-gateway/test/latency.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { time } from "../src/evals/latency.js";

describe("time", () => {
  it("measures elapsed ms with an injected clock", async () => {
    let t = 1000;
    const now = () => t;
    const out = await time(async () => {
      t = 1350;
      return "done";
    }, now);
    expect(out.ms).toBe(350);
    expect(out.value).toBe("done");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter eval-gateway test latency`
Expected: FAIL — module not found.

- [ ] **Step 3: Write the implementation**

`packages/eval-gateway/src/evals/latency.ts`:

```ts
export async function time<T>(
  fn: () => Promise<T>,
  now: () => number = Date.now,
): Promise<{ ms: number; value: T }> {
  const start = now();
  const value = await fn();
  return { ms: now() - start, value };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter eval-gateway test latency`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/eval-gateway/src/evals/latency.ts packages/eval-gateway/test/latency.test.ts
git commit -m "feat: add timed-call helper for latency measurement"
```

---

### Task 6: LLM judge eval

**Files:**
- Create: `packages/eval-gateway/src/evals/llmJudge.ts`
- Test: `packages/eval-gateway/test/llmJudge.test.ts`

**Interfaces:**
- Consumes: `Judge` from `trace.ts`; the structural `OpenAILike` client (defined here, re-exported later by gateway).
- Produces:
  - `type OpenAILike = { chat: { completions: { create(params: any): Promise<any> } } }`
  - `runJudge(args: { client: OpenAILike; judgeModel: string; criteria: string; primaryContent: string; shadowContent: string }): Promise<Judge | undefined>` — calls the judge model, parses strict JSON `{verdict, score, reasoning}`. Returns `undefined` on malformed output (never throws).

- [ ] **Step 1: Write the failing test**

`packages/eval-gateway/test/llmJudge.test.ts`:

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter eval-gateway test llmJudge`
Expected: FAIL — module not found.

- [ ] **Step 3: Write the implementation**

`packages/eval-gateway/src/evals/llmJudge.ts`:

```ts
import type { Judge } from "../trace.js";

export type OpenAILike = {
  chat: { completions: { create(params: any): Promise<any> } };
};

function parseJudge(raw: string): Judge | undefined {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) return undefined;
  try {
    const obj = JSON.parse(raw.slice(start, end + 1));
    if (obj.verdict !== "pass" && obj.verdict !== "fail") return undefined;
    if (typeof obj.score !== "number") return undefined;
    return {
      verdict: obj.verdict,
      score: obj.score,
      reasoning: typeof obj.reasoning === "string" ? obj.reasoning : "",
    };
  } catch {
    return undefined;
  }
}

export async function runJudge(args: {
  client: OpenAILike;
  judgeModel: string;
  criteria: string;
  primaryContent: string;
  shadowContent: string;
}): Promise<Judge | undefined> {
  const { client, judgeModel, criteria, primaryContent, shadowContent } = args;
  const prompt =
    `You are grading whether a SHADOW response is acceptable versus a PRIMARY response.\n` +
    `Criteria: ${criteria}\n\n` +
    `PRIMARY:\n${primaryContent}\n\nSHADOW:\n${shadowContent}\n\n` +
    `Respond with ONLY a JSON object: ` +
    `{"verdict":"pass"|"fail","score":<0-1>,"reasoning":"<short>"}.`;
  try {
    const res = await client.chat.completions.create({
      model: judgeModel,
      messages: [{ role: "user", content: prompt }],
    });
    const content = res?.choices?.[0]?.message?.content ?? "";
    return parseJudge(content);
  } catch {
    return undefined;
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter eval-gateway test llmJudge`
Expected: PASS, 4 tests.

- [ ] **Step 5: Commit**

```bash
git add packages/eval-gateway/src/evals/llmJudge.ts packages/eval-gateway/test/llmJudge.test.ts
git commit -m "feat: add LLM judge eval with defensive JSON parsing"
```

---

### Task 7: Redis storage adapter

**Files:**
- Create: `packages/eval-gateway/src/storage.ts`
- Test: `packages/eval-gateway/test/storage.test.ts`

**Interfaces:**
- Consumes: `Trace` from `trace.ts`.
- Produces:
  - `type RedisLike = { set(k: string, v: unknown, o?: { ex?: number }): Promise<unknown>; zadd(k: string, m: { score: number; member: string }): Promise<unknown>; expire(k: string, s: number): Promise<unknown>; zrange(k: string, a: number, b: number, o?: { rev?: boolean }): Promise<string[]>; mget<T = unknown>(...keys: string[]): Promise<(T | null)[]> }`
  - `class TraceStore { constructor(redis: RedisLike); writeTrace(t: Trace): Promise<void>; readTraces(limit?: number): Promise<Trace[]> }`
  - `createStore(opts?: { url?: string; token?: string }): TraceStore` — builds a real `@upstash/redis` client (`Redis.fromEnv()` when no opts).
- **Note on `@upstash/redis`:** `set(key, obj, { ex })` auto-serializes objects to JSON and `mget`/`get` auto-parse them back. `TraceStore` therefore stores/reads plain `Trace` objects, not strings.

- [ ] **Step 1: Write the failing test**

`packages/eval-gateway/test/storage.test.ts`:

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter eval-gateway test storage`
Expected: FAIL — module not found.

- [ ] **Step 3: Write the implementation**

`packages/eval-gateway/src/storage.ts`:

```ts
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter eval-gateway test storage`
Expected: PASS, 2 tests.

- [ ] **Step 5: Commit**

```bash
git add packages/eval-gateway/src/storage.ts packages/eval-gateway/test/storage.test.ts
git commit -m "feat: add Upstash Redis TraceStore with 72h TTL and index"
```

---

### Task 8: Report aggregation + recommendation

**Files:**
- Create: `packages/eval-gateway/src/report.ts`
- Test: `packages/eval-gateway/test/report.test.ts`

**Interfaces:**
- Consumes: `Trace`, `ShadowResult` from `trace.ts`.
- Produces:
  - `type CandidateSummary = { model: string; requests: number; qualityPassRate: number; avgLatencyPrimaryMs: number; avgLatencyShadowMs: number; totalCostPrimaryUsd: number; totalCostShadowUsd: number; recommendation: string }`
  - `summarize(traces: Trace[]): { primaryModel: string; candidates: CandidateSummary[] }`
  - `formatReport(input: { primaryModel: string; candidates: CandidateSummary[] }): string`
- **Quality pass rate:** fraction of that shadow's evaluated requests where `judge.verdict === "pass"`; if no judge results exist for the candidate, fall back to the fraction where `jsonValid === true`.
- **Recommendation:** if `qualityPassRate >= 0.85` AND (`totalCostShadowUsd < totalCostPrimaryUsd` OR `avgLatencyShadowMs < avgLatencyPrimaryMs`) → `"Route traffic to <model>."`; else `"Keep the primary model (<reason>)."` With `requests === 0`, `"No data yet."`.

- [ ] **Step 1: Write the failing test**

`packages/eval-gateway/test/report.test.ts`:

```ts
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
});

describe("formatReport", () => {
  it("renders the primary and candidate lines", () => {
    const text = formatReport(summarize([mk({}), mk({}), mk({}), mk({})]));
    expect(text).toContain("Primary model: anthropic/claude-sonnet-4");
    expect(text).toContain("Candidate: z-ai/glm-4.5");
    expect(text).toContain("Requests evaluated: 4");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter eval-gateway test report`
Expected: FAIL — module not found.

- [ ] **Step 3: Write the implementation**

`packages/eval-gateway/src/report.ts`:

```ts
import type { Trace, ShadowResult } from "./trace.js";

export type CandidateSummary = {
  model: string;
  requests: number;
  qualityPassRate: number;
  avgLatencyPrimaryMs: number;
  avgLatencyShadowMs: number;
  totalCostPrimaryUsd: number;
  totalCostShadowUsd: number;
  recommendation: string;
};

function recommend(c: Omit<CandidateSummary, "recommendation">): string {
  if (c.requests === 0) return "No data yet.";
  const cheaper = c.totalCostShadowUsd < c.totalCostPrimaryUsd;
  const faster = c.avgLatencyShadowMs < c.avgLatencyPrimaryMs;
  if (c.qualityPassRate >= 0.85 && (cheaper || faster)) {
    return `Route traffic to ${c.model}.`;
  }
  if (c.qualityPassRate < 0.85) return `Keep the primary model (quality below threshold).`;
  return `Keep the primary model (no cost or latency win).`;
}

export function summarize(traces: Trace[]): {
  primaryModel: string;
  candidates: CandidateSummary[];
} {
  const primaryModel = traces[0]?.request.primaryModel ?? "unknown";
  const byModel = new Map<string, { shadows: ShadowResult[]; primLat: number[]; primCost: number[] }>();

  for (const t of traces) {
    for (const s of t.shadows) {
      const g = byModel.get(s.model) ?? { shadows: [], primLat: [], primCost: [] };
      g.shadows.push(s);
      g.primLat.push(t.primary.latencyMs);
      g.primCost.push(t.primary.costUsd ?? 0);
      byModel.set(s.model, g);
    }
  }

  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

  const candidates: CandidateSummary[] = [];
  for (const [model, g] of byModel) {
    const judged = g.shadows.filter((s) => s.judge);
    const passRate = judged.length
      ? judged.filter((s) => s.judge!.verdict === "pass").length / judged.length
      : g.shadows.filter((s) => s.jsonValid).length / g.shadows.length;
    const base = {
      model,
      requests: g.shadows.length,
      qualityPassRate: passRate,
      avgLatencyPrimaryMs: avg(g.primLat),
      avgLatencyShadowMs: avg(g.shadows.map((s) => s.latencyMs ?? 0)),
      totalCostPrimaryUsd: sum(g.primCost),
      totalCostShadowUsd: sum(g.shadows.map((s) => s.costUsd ?? 0)),
    };
    candidates.push({ ...base, recommendation: recommend(base) });
  }
  return { primaryModel, candidates };
}

export function formatReport(input: {
  primaryModel: string;
  candidates: CandidateSummary[];
}): string {
  const pct = (n: number) => `${Math.round(n * 100)}%`;
  const s = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
  const usd = (n: number) => `$${n.toFixed(2)}`;
  const blocks = input.candidates.map((c) =>
    [
      `Candidate: ${c.model}`,
      `Requests evaluated: ${c.requests}`,
      `Quality pass rate: ${pct(c.qualityPassRate)}`,
      `Average latency: ${s(c.avgLatencyPrimaryMs)} -> ${s(c.avgLatencyShadowMs)}`,
      `Estimated cost: ${usd(c.totalCostPrimaryUsd)} -> ${usd(c.totalCostShadowUsd)}`,
      `Recommendation:`,
      c.recommendation,
    ].join("\n"),
  );
  return [`Primary model: ${input.primaryModel}`, "", ...blocks].join("\n\n");
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter eval-gateway test report`
Expected: PASS, 4 tests.

- [ ] **Step 5: Commit**

```bash
git add packages/eval-gateway/src/report.ts packages/eval-gateway/test/report.test.ts
git commit -m "feat: add report aggregation, recommendation, and formatting"
```

---

### Task 9: Gateway core — non-blocking mirror + flush

**Files:**
- Create: `packages/eval-gateway/src/gateway.ts`
- Test: `packages/eval-gateway/test/gateway.test.ts`

**Interfaces:**
- Consumes: `OpenAILike` from `evals/llmJudge.ts`; `TraceStore` (only the `writeTrace` method is used, typed structurally as `TraceSink`); `extractCost`, `isJsonValid`, `contentOf`, `time`, `runJudge`; `Trace`, `PrimaryResult`, `ShadowResult` from `trace.ts`.
- Produces:
  - `type EvalGatewayConfig = { primary: string; shadows: string[]; evals?: { latency?: boolean; cost?: boolean; jsonValidity?: boolean; llmJudge?: { enabled: boolean; judgeModel: string; criteria: string } }; onError?: (err: unknown) => void }`
  - `type TraceSink = { writeTrace(t: Trace): Promise<void> }`
  - `type EvalGatewayClient = { chat: { completions: { create(params: any): Promise<any> } }; flush(): Promise<void> }`
  - `buildGateway(openai: OpenAILike, config: EvalGatewayConfig, sink: TraceSink, deps?: { now?: () => number; genId?: () => string }): EvalGatewayClient` — the dependency-injected core (real factory wired in Task 10).

- [ ] **Step 1: Write the failing test**

`packages/eval-gateway/test/gateway.test.ts`:

```ts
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
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter eval-gateway test gateway`
Expected: FAIL — module not found.

- [ ] **Step 3: Write the implementation**

`packages/eval-gateway/src/gateway.ts`:

```ts
import type { OpenAILike } from "./evals/llmJudge.js";
import { runJudge } from "./evals/llmJudge.js";
import { isJsonValid, contentOf } from "./evals/jsonValidity.js";
import { time } from "./evals/latency.js";
import { extractCost } from "./cost.js";
import type { Trace, PrimaryResult, ShadowResult } from "./trace.js";

export type EvalGatewayConfig = {
  primary: string;
  shadows: string[];
  evals?: {
    latency?: boolean;
    cost?: boolean;
    jsonValidity?: boolean;
    llmJudge?: { enabled: boolean; judgeModel: string; criteria: string };
  };
  onError?: (err: unknown) => void;
};

export type TraceSink = { writeTrace(t: Trace): Promise<void> };

export type EvalGatewayClient = {
  chat: { completions: { create(params: any): Promise<any> } };
  flush(): Promise<void>;
};

const withUsage = (params: any, model: string) => ({
  ...params,
  model,
  usage: { include: true, ...(params.usage ?? {}) },
});

export function buildGateway(
  openai: OpenAILike,
  config: EvalGatewayConfig,
  sink: TraceSink,
  deps?: { now?: () => number; genId?: () => string },
): EvalGatewayClient {
  const now = deps?.now ?? Date.now;
  const genId = deps?.genId ?? (() => crypto.randomUUID());
  const onError = config.onError ?? ((e) => console.warn("[eval-gateway]", e));
  const pending = new Set<Promise<unknown>>();
  let warnedStream = false;

  async function evalShadow(
    model: string,
    messages: unknown[],
    primaryContent: string,
  ): Promise<ShadowResult> {
    try {
      const { ms, value } = await time(
        () => openai.chat.completions.create(withUsage({ messages }, model)),
        now,
      );
      const content = contentOf(value);
      const { costUsd, tokens } = extractCost(value, model);
      const shadow: ShadowResult = {
        model,
        latencyMs: ms,
        costUsd,
        tokens,
        content,
        jsonValid: isJsonValid(content),
      };
      const j = config.evals?.llmJudge;
      if (j?.enabled) {
        shadow.judge = await runJudge({
          client: openai,
          judgeModel: j.judgeModel,
          criteria: j.criteria,
          primaryContent,
          shadowContent: content,
        });
      }
      return shadow;
    } catch (err) {
      return { model, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async function mirror(
    primaryModel: string,
    messages: unknown[],
    metadata: Record<string, unknown> | undefined,
    primaryResult: PrimaryResult,
  ): Promise<void> {
    try {
      const primaryContent = primaryResult.content;
      const shadows = await Promise.all(
        config.shadows.map((m) => evalShadow(m, messages, primaryContent)),
      );
      const trace: Trace = {
        id: genId(),
        createdAt: now(),
        request: { primaryModel, messages, metadata },
        primary: primaryResult,
        shadows,
      };
      await sink.writeTrace(trace);
    } catch (err) {
      onError(err);
    }
  }

  async function create(params: any): Promise<any> {
    const primaryModel = params.model === "primary" ? config.primary : params.model;

    if (params.stream) {
      if (!warnedStream) {
        warnedStream = true;
        onError(new Error("streaming requests are passed through and not mirrored in the MVP"));
      }
      return openai.chat.completions.create({ ...params, model: primaryModel });
    }

    const { ms, value } = await time(
      () => openai.chat.completions.create(withUsage(params, primaryModel)),
      now,
    );
    const content = contentOf(value);
    const { costUsd, tokens } = extractCost(value, primaryModel);
    const primaryResult: PrimaryResult = {
      model: primaryModel,
      latencyMs: ms,
      costUsd,
      tokens,
      content,
      jsonValid: isJsonValid(content),
    };

    const job = mirror(primaryModel, params.messages ?? [], params.metadata, primaryResult)
      .catch(onError);
    pending.add(job);
    void job.finally(() => pending.delete(job));

    return value;
  }

  return {
    chat: { completions: { create } },
    async flush() {
      await Promise.allSettled([...pending]);
    },
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter eval-gateway test gateway`
Expected: PASS, 6 tests.

- [ ] **Step 5: Commit**

```bash
git add packages/eval-gateway/src/gateway.ts packages/eval-gateway/test/gateway.test.ts
git commit -m "feat: add gateway core with non-blocking mirror, evals, and flush"
```

---

### Task 10: Public factory + package exports

**Files:**
- Modify: `packages/eval-gateway/src/index.ts`
- Test: `packages/eval-gateway/test/index.test.ts`

**Interfaces:**
- Consumes: `buildGateway`, `EvalGatewayConfig`, `EvalGatewayClient`, `TraceSink` from `gateway.ts`; `createStore` from `storage.ts`; types from `trace.ts`; `summarize`, `formatReport` from `report.ts`.
- Produces:
  - `createEvalGateway(openai: OpenAILike, config: EvalGatewayConfig & { redis?: { url: string; token: string } }): EvalGatewayClient` — wires a real `TraceStore` (via `createStore`) into `buildGateway`.
  - Re-exports: `type Trace`, `type ShadowResult`, `type PrimaryResult`, `type Judge`, `type EvalGatewayConfig`, `type EvalGatewayClient`, `type CandidateSummary`, `createStore`, `TraceStore`, `summarize`, `formatReport`, `VERSION`.

- [ ] **Step 1: Write the failing test**

`packages/eval-gateway/test/index.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { createEvalGateway } from "../src/index.js";

describe("createEvalGateway", () => {
  it("returns a client shaped like chat.completions.create + flush", () => {
    const openai = { chat: { completions: { create: async () => ({ choices: [{ message: { content: "" } }] }) } } };
    const client = createEvalGateway(openai, {
      primary: "p", shadows: [], redis: { url: "https://x", token: "t" },
    });
    expect(typeof client.chat.completions.create).toBe("function");
    expect(typeof client.flush).toBe("function");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter eval-gateway test index`
Expected: FAIL — `createEvalGateway` is not exported.

- [ ] **Step 3: Write the implementation**

Replace `packages/eval-gateway/src/index.ts` with:

```ts
import type { OpenAILike } from "./evals/llmJudge.js";
import { buildGateway, type EvalGatewayConfig, type EvalGatewayClient } from "./gateway.js";
import { createStore } from "./storage.js";

export const VERSION = "0.1.0";

export function createEvalGateway(
  openai: OpenAILike,
  config: EvalGatewayConfig & { redis?: { url: string; token: string } },
): EvalGatewayClient {
  const store = createStore(config.redis);
  return buildGateway(openai, config, store);
}

export { createStore, TraceStore } from "./storage.js";
export { summarize, formatReport } from "./report.js";
export type { CandidateSummary } from "./report.js";
export type { EvalGatewayConfig, EvalGatewayClient } from "./gateway.js";
export type { OpenAILike } from "./evals/llmJudge.js";
export type { Trace, ShadowResult, PrimaryResult, Judge, Tokens } from "./trace.js";
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter eval-gateway test index`
Expected: PASS.

- [ ] **Step 5: Run the full package test suite + build**

Run: `pnpm --filter eval-gateway test && pnpm --filter eval-gateway build`
Expected: all tests PASS; `dist/index.js`, `dist/index.d.ts`, `dist/cli.js` NOT yet (cli in Task 11) — build of `cli.ts` will fail until Task 11. **Only run `test` here; defer `build` to Task 11.**

Run instead: `pnpm --filter eval-gateway test`
Expected: all tests PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/eval-gateway/src/index.ts packages/eval-gateway/test/index.test.ts
git commit -m "feat: add createEvalGateway public factory and package exports"
```

---

### Task 11: CLI — `report` and `learn`

**Files:**
- Create: `packages/eval-gateway/src/learn.ts`
- Create: `packages/eval-gateway/src/cli.ts`
- Test: `packages/eval-gateway/test/learn.test.ts`

**Interfaces:**
- Consumes: `OpenAILike` from `evals/llmJudge.js`; `Trace` from `trace.js`; `createStore`, `summarize`, `formatReport` from their modules.
- Produces:
  - `buildLearnPrompt(traces: Trace[], sampleSize?: number): string` — builds a prompt embedding up to `sampleSize` sampled request messages.
  - `learnCriteria(args: { client: OpenAILike; model: string; traces: Trace[] }): Promise<string>` — returns the model's suggested criteria text.
  - `cli.ts` default entry: `eval-gateway report` and `eval-gateway learn` (reads env via `dotenv/config`).

- [ ] **Step 1: Write the failing test**

`packages/eval-gateway/test/learn.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { buildLearnPrompt, learnCriteria } from "../src/learn.js";
import type { Trace } from "../src/trace.js";

const t = (msg: string): Trace => ({
  id: "x", createdAt: 1,
  request: { primaryModel: "p", messages: [{ role: "user", content: msg }] },
  primary: { model: "p", latencyMs: 1, content: "y" },
  shadows: [],
});

describe("buildLearnPrompt", () => {
  it("includes sampled request content", () => {
    const p = buildLearnPrompt([t("summarize this ticket"), t("classify sentiment")]);
    expect(p).toContain("summarize this ticket");
    expect(p).toContain("classify sentiment");
  });
  it("caps the number of samples", () => {
    const many = Array.from({ length: 50 }, (_, i) => t(`req ${i}`));
    const p = buildLearnPrompt(many, 5);
    expect(p).toContain("req 0");
    expect(p).not.toContain("req 40");
  });
});

describe("learnCriteria", () => {
  it("returns the model's suggested criteria text", async () => {
    const client = { chat: { completions: { create: async () => ({ choices: [{ message: { content: "Preserve key facts." } }] }) } } };
    const out = await learnCriteria({ client, model: "m", traces: [t("hi")] });
    expect(out).toBe("Preserve key facts.");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter eval-gateway test learn`
Expected: FAIL — module not found.

- [ ] **Step 3: Write `learn.ts`**

`packages/eval-gateway/src/learn.ts`:

```ts
import type { OpenAILike } from "./evals/llmJudge.js";
import type { Trace } from "./trace.js";

export function buildLearnPrompt(traces: Trace[], sampleSize = 20): string {
  const samples = traces.slice(0, sampleSize).map((t, i) => {
    const text = JSON.stringify(t.request.messages);
    return `Request ${i}: ${text.slice(0, 500)}`;
  });
  return (
    `You are designing evaluation criteria for an LLM application.\n` +
    `Below is a sample of real requests this app sends. Infer what the app does, ` +
    `then write concise, concrete criteria a judge model should use to decide whether ` +
    `a cheaper/alternative model's response is acceptable. Return only the criteria text.\n\n` +
    samples.join("\n")
  );
}

export async function learnCriteria(args: {
  client: OpenAILike;
  model: string;
  traces: Trace[];
}): Promise<string> {
  const res = await args.client.chat.completions.create({
    model: args.model,
    messages: [{ role: "user", content: buildLearnPrompt(args.traces) }],
  });
  return res?.choices?.[0]?.message?.content ?? "";
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter eval-gateway test learn`
Expected: PASS, 3 tests.

- [ ] **Step 5: Write `cli.ts`**

`packages/eval-gateway/src/cli.ts`:

```ts
import "dotenv/config";
import OpenAI from "openai";
import { createStore } from "./storage.js";
import { summarize, formatReport } from "./report.js";
import { learnCriteria } from "./learn.js";

async function main() {
  const cmd = process.argv[2];
  const store = createStore();

  if (cmd === "report") {
    const traces = await store.readTraces();
    console.log(formatReport(summarize(traces)));
    return;
  }

  if (cmd === "learn") {
    const traces = await store.readTraces();
    if (traces.length === 0) {
      console.log("No traces stored yet. Send some traffic through the gateway first.");
      return;
    }
    const client = new OpenAI({
      baseURL: "https://openrouter.ai/api/v1",
      apiKey: process.env.OPENROUTER_API_KEY,
    });
    const model = process.env.EVAL_GATEWAY_LEARN_MODEL ?? "openai/gpt-4.1-mini";
    const criteria = await learnCriteria({ client: client as any, model, traces });
    console.log("Suggested judge criteria:\n");
    console.log(criteria);
    return;
  }

  console.log("Usage: eval-gateway <report|learn>");
  process.exit(cmd ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
```

- [ ] **Step 6: Add `openai` as a devDependency for the CLI build**

Run: `pnpm --filter eval-gateway add -D openai`
Expected: `openai` added (CLI imports it; it is already a peer dep for consumers).

- [ ] **Step 7: Build and smoke-test the CLI**

Run: `pnpm --filter eval-gateway build`
Expected: `dist/index.js`, `dist/cli.js`, `dist/index.d.ts` produced with no type errors.

Run: `pnpm --filter eval-gateway exec node dist/cli.js`
Expected: prints `Usage: eval-gateway <report|learn>`.

- [ ] **Step 8: Commit**

```bash
git add packages/eval-gateway/src/learn.ts packages/eval-gateway/src/cli.ts packages/eval-gateway/test/learn.test.ts packages/eval-gateway/package.json pnpm-lock.yaml
git commit -m "feat: add report and learn CLI commands"
```

---

### Task 12: End-to-end live smoke script (manual, optional)

**Files:**
- Create: `packages/eval-gateway/scripts/smoke.ts`

**Interfaces:**
- Consumes: `createEvalGateway` from `src/index.ts`.
- Produces: a runnable script that sends one real request through the gateway and writes a trace to the ephemeral Redis. Requires `OPENROUTER_API_KEY` in `.env`.

- [ ] **Step 1: Write the script**

`packages/eval-gateway/scripts/smoke.ts`:

```ts
import "dotenv/config";
import OpenAI from "openai";
import { createEvalGateway } from "../src/index.js";

async function main() {
  const openrouter = new OpenAI({
    baseURL: "https://openrouter.ai/api/v1",
    apiKey: process.env.OPENROUTER_API_KEY,
  });
  const client = createEvalGateway(openrouter as any, {
    primary: "openai/gpt-4.1-mini",
    shadows: ["z-ai/glm-4.5"],
    evals: { latency: true, cost: true, jsonValidity: true },
  });

  const res = await client.chat.completions.create({
    model: "primary",
    messages: [{ role: "user", content: "Summarize: the printer is jammed and the user is upset." }],
  });
  console.log("Primary response:", res.choices[0].message.content);
  await client.flush();
  console.log("Trace written. Run `pnpm --filter eval-gateway cli report` to view.");
}

main().catch((e) => { console.error(e); process.exit(1); });
```

- [ ] **Step 2: Run it (requires OPENROUTER_API_KEY)**

Run: `pnpm --filter eval-gateway exec tsx scripts/smoke.ts`
Expected: prints a primary response, then "Trace written."
If `OPENROUTER_API_KEY` is unset, the primary call fails with a 401 — set the key in `.env` first.

- [ ] **Step 3: Verify the report reads the live trace**

Run: `pnpm --filter eval-gateway exec tsx src/cli.ts report`
Expected: prints `Primary model: openai/gpt-4.1-mini` and a `Candidate: z-ai/glm-4.5` block with `Requests evaluated: 1`.

- [ ] **Step 4: Commit**

```bash
git add packages/eval-gateway/scripts/smoke.ts
git commit -m "chore: add live end-to-end smoke script"
```

---

### Task 13: Next.js dashboard

**Files:**
- Create: `apps/dashboard/package.json`
- Create: `apps/dashboard/next.config.mjs`
- Create: `apps/dashboard/tsconfig.json`
- Create: `apps/dashboard/app/layout.tsx`
- Create: `apps/dashboard/app/globals.css`
- Create: `apps/dashboard/app/page.tsx` (summary cards + request table)
- Create: `apps/dashboard/app/trace/[id]/page.tsx` (comparison view)
- Create: `apps/dashboard/lib/data.ts` (Redis read via eval-gateway helpers)

**Interfaces:**
- Consumes: `createStore`, `summarize`, and types `Trace`, `CandidateSummary` from the workspace `eval-gateway` package.
- Produces: a running dashboard at `http://localhost:3000`.

- [ ] **Step 1: Create the app package + config**

`apps/dashboard/package.json`:

```json
{
  "name": "dashboard",
  "private": true,
  "type": "module",
  "scripts": { "dev": "next dev", "build": "next build", "start": "next start" },
  "dependencies": {
    "eval-gateway": "workspace:*",
    "next": "^14.2.0",
    "react": "^18.3.0",
    "react-dom": "^18.3.0"
  },
  "devDependencies": {
    "@types/node": "^20.11.0",
    "@types/react": "^18.3.0",
    "typescript": "^5.4.0"
  }
}
```

`apps/dashboard/next.config.mjs`:

```js
/** @type {import('next').NextConfig} */
export default { transpilePackages: ["eval-gateway"] };
```

`apps/dashboard/tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["DOM", "ES2022"],
    "jsx": "preserve",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "plugins": [{ "name": "next" }]
  },
  "include": ["next-env.d.ts", "**/*.ts", "**/*.tsx", ".next/types/**/*.ts"]
}
```

- [ ] **Step 2: Data helper**

`apps/dashboard/lib/data.ts`:

```ts
import { createStore, summarize, type Trace, type CandidateSummary } from "eval-gateway";

export async function getTraces(): Promise<Trace[]> {
  return createStore().readTraces();
}

export async function getSummary(): Promise<{ primaryModel: string; candidates: CandidateSummary[] }> {
  return summarize(await getTraces());
}
```

- [ ] **Step 3: Layout + styles**

`apps/dashboard/app/layout.tsx`:

```tsx
import "./globals.css";
export const metadata = { title: "Eval Gateway" };
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (<html lang="en"><body>{children}</body></html>);
}
```

`apps/dashboard/app/globals.css`:

```css
* { box-sizing: border-box; }
body { font-family: ui-sans-serif, system-ui, sans-serif; margin: 0; background: #0b0d10; color: #e6e8eb; }
main { max-width: 1000px; margin: 0 auto; padding: 32px; }
h1 { font-size: 22px; } h2 { font-size: 16px; color: #9aa4af; }
.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 16px; margin: 16px 0 32px; }
.card { background: #14181d; border: 1px solid #232a31; border-radius: 12px; padding: 16px; }
.rec { color: #7ee787; margin-top: 8px; font-size: 13px; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #232a31; }
a { color: #79c0ff; text-decoration: none; }
.bad { color: #ff7b72; } .good { color: #7ee787; }
```

- [ ] **Step 4: Home page — summary cards + request table**

`apps/dashboard/app/page.tsx`:

```tsx
import Link from "next/link";
import { getSummary, getTraces } from "../lib/data";

export const dynamic = "force-dynamic";

export default async function Page() {
  const [summary, traces] = await Promise.all([getSummary(), getTraces()]);
  const s = (ms?: number) => (ms == null ? "—" : `${(ms / 1000).toFixed(1)}s`);
  const usd = (n?: number) => (n == null ? "—" : `$${n.toFixed(4)}`);

  return (
    <main>
      <h1>Eval Gateway</h1>
      <h2>Primary: {summary.primaryModel}</h2>

      <div className="cards">
        {summary.candidates.map((c) => (
          <div className="card" key={c.model}>
            <strong>{c.model}</strong>
            <div>Requests: {c.requests}</div>
            <div>Quality pass rate: {Math.round(c.qualityPassRate * 100)}%</div>
            <div>Latency: {s(c.avgLatencyPrimaryMs)} → {s(c.avgLatencyShadowMs)}</div>
            <div>Cost: {usd(c.totalCostPrimaryUsd)} → {usd(c.totalCostShadowUsd)}</div>
            <div className="rec">{c.recommendation}</div>
          </div>
        ))}
        {summary.candidates.length === 0 && <div className="card">No traces yet.</div>}
      </div>

      <h2>Recent requests</h2>
      <table>
        <thead><tr><th>Time</th><th>Primary</th><th>Shadows</th><th></th></tr></thead>
        <tbody>
          {traces.map((t) => (
            <tr key={t.id}>
              <td>{new Date(t.createdAt).toLocaleString()}</td>
              <td>{t.primary.model} ({s(t.primary.latencyMs)})</td>
              <td>{t.shadows.map((sh) => (
                <span key={sh.model}>
                  {sh.model}{sh.error ? <span className="bad"> ✗</span>
                    : sh.judge ? <span className={sh.judge.verdict === "pass" ? "good" : "bad"}> {sh.judge.verdict}</span>
                    : ""}{"  "}
                </span>
              ))}</td>
              <td><Link href={`/trace/${t.id}`}>view</Link></td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  );
}
```

- [ ] **Step 5: Trace comparison page**

`apps/dashboard/app/trace/[id]/page.tsx`:

```tsx
import Link from "next/link";
import { getTraces } from "../../../lib/data";

export const dynamic = "force-dynamic";

export default async function TracePage({ params }: { params: { id: string } }) {
  const traces = await getTraces();
  const t = traces.find((x) => x.id === params.id);
  if (!t) return (<main><p>Trace not found (may have expired).</p><Link href="/">← back</Link></main>);

  return (
    <main>
      <Link href="/">← back</Link>
      <h1>Trace {t.id.slice(0, 8)}</h1>
      <h2>Prompt</h2>
      <pre className="card" style={{ whiteSpace: "pre-wrap" }}>{JSON.stringify(t.request.messages, null, 2)}</pre>

      <h2>Primary — {t.primary.model}</h2>
      <pre className="card" style={{ whiteSpace: "pre-wrap" }}>{t.primary.content}</pre>

      {t.shadows.map((sh) => (
        <div key={sh.model}>
          <h2>Shadow — {sh.model}</h2>
          {sh.error
            ? <p className="bad">Error: {sh.error}</p>
            : <>
                <pre className="card" style={{ whiteSpace: "pre-wrap" }}>{sh.content}</pre>
                <div>Latency: {sh.latencyMs}ms · JSON valid: {String(sh.jsonValid)}
                  {sh.judge && ` · Judge: ${sh.judge.verdict} (${sh.judge.score}) — ${sh.judge.reasoning}`}</div>
              </>}
        </div>
      ))}
    </main>
  );
}
```

- [ ] **Step 6: Install and run**

Run: `pnpm install`
Then: `pnpm --filter eval-gateway build` (dashboard consumes built `dist`).
Then: `pnpm --filter dashboard dev`
Expected: dashboard at `http://localhost:3000`. With the smoke trace present (Task 12), a summary card and one table row render; clicking "view" opens the comparison. If empty, it shows "No traces yet."

- [ ] **Step 7: Commit**

```bash
git add apps/dashboard
git commit -m "feat: add Next.js dashboard (summary cards, request table, comparison view)"
```

---

## Self-Review Notes

- **Spec coverage:** SDK wrapper (T9/T10), OpenRouter via peer `openai` (T9–T12), primary+shadows (T9), non-blocking + never-throw + flush (T9), Redis 72h storage (T7), evals latency/cost/jsonValidity/llmJudge (T3–T6, wired T9), `report` (T8/T11), `learn` auto-eval (T11), dashboard list+comparison+summary (T13). All spec §2 in-scope items map to a task.
- **Out-of-scope kept out:** no sampling, health-gate, Slack, streaming mirror, or redaction implemented (spec §2 future).
- **Type consistency:** `Trace`/`ShadowResult`/`PrimaryResult`/`Judge`/`Tokens` defined once (T2) and imported everywhere; `OpenAILike` defined in T6 and reused (T9–T12); `TraceSink` (T9) matches `TraceStore.writeTrace` (T7); `summarize`/`formatReport`/`CandidateSummary` names consistent across T8/T11/T13.
- **Build ordering caveat:** `cli.ts` (imports `openai`) is added in T11; do not run `pnpm build` before T11 (noted in T10 Step 5).
