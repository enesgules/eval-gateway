# Eval Gateway — Design Spec

**Date:** 2026-07-01
**Status:** Approved for planning

## 1. Summary

Eval Gateway is an SDK-first LLM traffic layer. A developer wraps their existing
OpenAI-compatible OpenRouter client. Production traffic keeps flowing to the
**primary** model unchanged. In the background, Eval Gateway **mirrors** each
request to one or more **shadow** models, evaluates the shadow responses against
the primary (latency, cost, JSON validity, optional LLM judge), and stores every
trace in ephemeral Upstash Redis. A CLI report and a Next.js dashboard surface
the comparison so the developer can decide when to switch or route traffic to a
better/cheaper model.

Shadow responses are never returned to the end user. Shadow failures never affect
production.

### Category context (from research)

This mirrors the shadow-testing pattern used by tools like Inference.net Catalyst:
keep prod on the current provider, mirror live traffic to a candidate, evaluate on
real requests, and signal when it's safe to switch. We borrow two ideas: (a) an
optional command that infers app-specific eval criteria from real traffic, and
(b) a clear switch recommendation in the report/dashboard. Sampling controls,
health-gated verdicts, and Slack alerts are explicitly **future work**.

## 2. Scope

**In scope (MVP):**
1. TypeScript SDK wrapping an OpenAI-compatible OpenRouter client.
2. OpenRouter support only.
3. Primary model + one or more shadow models.
4. Non-blocking, never-throwing shadow mirroring.
5. Trace storage in Upstash Redis (72h ephemeral TTL).
6. Evals: latency, estimated cost, JSON validity, optional LLM judge.
7. `eval-gateway report` CLI.
8. `eval-gateway learn` CLI — samples stored traces and proposes judge criteria.
9. Next.js dashboard: summary cards, request list, per-request comparison view.

**Out of scope (future):** hosted gateway mode, automatic routing rules, provider
fallback, task clustering, tool-call evals, Slack alerts, sampling/`sampleRate`,
health-gated "safe to switch" thresholds, streaming shadow comparison, prompt
redaction.

## 3. Public API

Drop-in against the OpenAI SDK, exactly as the developer already uses it.

```ts
import OpenAI from "openai";
import { createEvalGateway } from "eval-gateway";

const openrouter = new OpenAI({
  baseURL: "https://openrouter.ai/api/v1",
  apiKey: process.env.OPENROUTER_API_KEY,
});

const client = createEvalGateway(openrouter, {
  primary: "anthropic/claude-sonnet-4",
  shadows: ["z-ai/glm-4.5", "openai/gpt-4.1-mini"],
  evals: {
    latency: true,
    cost: true,
    jsonValidity: true,
    llmJudge: {
      enabled: true,
      judgeModel: "openai/gpt-4.1-mini",
      criteria:
        "The shadow response should preserve the important facts, follow the " +
        "user instruction, and be at least as useful as the primary response.",
    },
  },
});

const response = await client.chat.completions.create({
  model: "primary",
  messages: [{ role: "user", content: "Summarize this support ticket." }],
});

// Optional, for short-lived scripts / serverless: await pending mirror jobs.
await client.flush();
```

### Config type

```ts
type EvalGatewayConfig = {
  primary: string;
  shadows: string[];
  evals?: {
    latency?: boolean;        // default true
    cost?: boolean;           // default true
    jsonValidity?: boolean;   // default true
    llmJudge?: {
      enabled: boolean;
      judgeModel: string;
      criteria: string;
    };
  };
  redis?: { url: string; token: string }; // defaults to env (Redis.fromEnv())
  onError?: (err: unknown) => void;        // default: console.warn
};
```

## 4. SDK wrapper behavior (`gateway.ts`)

`createEvalGateway(openai, config)` returns a thin object exposing
`chat.completions.create` and `flush()`. On each `create(params)`:

1. **Resolve the primary model.** If `params.model === "primary"`, use
   `config.primary`; otherwise use `params.model` verbatim as this call's primary.
2. **Make the real primary call.** Send `params` with the resolved model and
   `usage: { include: true }` merged in (OpenRouter cost accounting). `await` it.
3. **Return the primary response to the caller immediately.** This is the only
   work on the user's critical path. Nothing below is awaited by the caller.
4. **Kick off a detached background job** (tracked in an internal pending set):
   - For each shadow model, call `create` with the same messages/params and the
     shadow model, measuring latency. Each shadow call is independently
     try/caught — a failure records `error` on that shadow and continues.
   - Run enabled evals for the primary and each shadow.
   - Build the `Trace` and write it to Redis.
   - The entire job is wrapped so no error can escape; errors go to
     `config.onError`.

**Streaming:** MVP supports non-streaming `create`. If `params.stream === true`,
pass the primary stream through unchanged and skip mirroring, warning once.

**`flush()`** resolves when all pending background jobs settle. Production request
latency equals primary latency; verified by test.

## 5. Evals (`evals/`)

Each eval is a pure, independently testable function.

- **latency** (`latency.ts`): wall-clock ms captured around each call. Stored per
  response; comparison (primary vs shadow) is computed at report/UI time.
- **cost** (`cost.ts`): read `response.usage.cost` (OpenRouter). If absent, fall
  back to a small `{ model: { inputPer1k, outputPer1k } }` table × token usage.
  Return `costUsd` and `tokens`.
- **jsonValidity** (`jsonValidity.ts`): `JSON.parse` the message content →
  boolean. Computed for the primary and every shadow.
- **llmJudge** (`llmJudge.ts`): one `create` call to `judgeModel` with a fixed
  prompt embedding `criteria`, the primary output, and the shadow output.
  Instructed to return strict JSON `{ verdict: "pass" | "fail", score: number,
  reasoning: string }` (0–1 score). Parsed defensively; a parse failure records
  the shadow's judge as `undefined` and logs via `onError`. Runs once per shadow.

## 6. Trace schema (`trace.ts`) — the shared contract

The dashboard imports this type from the package so read/write shapes can't drift.

```ts
type ShadowResult = {
  model: string;
  latencyMs?: number;
  costUsd?: number;
  tokens?: { input: number; output: number };
  content?: string;
  jsonValid?: boolean;
  judge?: { verdict: "pass" | "fail"; score: number; reasoning: string };
  error?: string;
};

type Trace = {
  id: string;               // uuid
  createdAt: number;        // epoch ms
  request: {
    primaryModel: string;
    messages: unknown[];    // full prompt, for drill-down
    metadata?: Record<string, unknown>;
  };
  primary: {
    model: string;
    latencyMs: number;
    costUsd?: number;
    tokens?: { input: number; output: number };
    content: string;
    jsonValid?: boolean;
  };
  shadows: ShadowResult[];
};
```

## 7. Storage (`storage.ts`) — Upstash Redis, 72h ephemeral

- Client: `Redis.fromEnv()` (or `config.redis`). Verified API:
  `set(key, value, { ex })` auto-serializes JSON; sorted sets via `zadd`/`zrange`.
- TTL constant: `EX = 259200` (72h).
- **Write a trace:**
  - `set("evalgw:trace:{id}", trace, { ex: EX })`
  - `zadd("evalgw:index", { score: createdAt, member: id })`
  - refresh index TTL: `expire("evalgw:index", EX)`
- **Read recent traces:** `zrange("evalgw:index", 0, -1, { rev: true })` → `mget`
  the trace keys → drop nulls (expired keys). Optional `limit`.
- Env: `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `OPENROUTER_API_KEY`.
- The adapter is written against a minimal Redis interface so tests can inject a
  fake in-memory implementation.

## 8. CLI (`cli.ts`)

Bin name `eval-gateway`.

### `eval-gateway report`

Reads all traces, groups shadows by model against the primary, and prints per
candidate:
- requests evaluated
- quality pass rate (judge pass %, else jsonValid %)
- average latency `primary → shadow`
- estimated cost `primary → shadow` (sum over evaluated requests)
- a heuristic **recommendation** string

Recommendation heuristic (simple, static): if a candidate's quality pass rate is
high (≥ ~85%) **and** it is cheaper or faster on average, recommend routing to it;
otherwise recommend keeping the primary, noting the reason. With zero traces,
print "no data yet." Target output:

```
Primary model: anthropic/claude-sonnet-4
Candidate: z-ai/glm-4.5
Requests evaluated: 124
Quality pass rate: 91%
Average latency: 2.8s -> 1.6s
Estimated cost: $12.40 -> $3.20
Recommendation:
Route summarization traffic to z-ai/glm-4.5.
Keep the primary model for complex reasoning and tool-calling requests.
```

### `eval-gateway learn`

Samples up to N recent stored traces (their prompts), sends them to a model, and
asks it to propose concrete, app-specific judge `criteria` for this traffic.
Prints the suggested criteria for the developer to paste into their config. This
is the lightweight version of auto-eval generation — no training pipeline, no
background RLM. Uses `OPENROUTER_API_KEY`; model defaults to a configurable id.

## 9. Next.js dashboard (`apps/dashboard`)

App Router, reads Redis server-side (imports `storage.ts` read helpers + `Trace`).

- **Summary cards** — one per shadow model: the same roll-up as `report`
  (requests, pass rate, avg latency delta, cost delta, recommendation).
- **Request table** — recent mirrored traces, one row each, columns for latency /
  cost / JSON-valid / judge verdict per model. Row links to the detail view.
- **`/trace/[id]` comparison** — the prompt, then each model's output side by
  side with its eval results, primary highlighted.

Styling: minimal and clean; not a focus of the MVP.

## 10. Repo layout — pnpm monorepo

```
eval-gateway/
├─ package.json               # pnpm workspaces
├─ pnpm-workspace.yaml
├─ packages/eval-gateway/     # SDK + CLI (the npm package)
│  ├─ src/
│  │  ├─ index.ts             # createEvalGateway, public types
│  │  ├─ gateway.ts           # wrapper + non-blocking mirror + flush()
│  │  ├─ trace.ts             # Trace / ShadowResult types
│  │  ├─ storage.ts           # Upstash Redis adapter (+ Redis interface)
│  │  ├─ cost.ts              # usage.cost extraction + token fallback
│  │  ├─ evals/
│  │  │  ├─ latency.ts
│  │  │  ├─ jsonValidity.ts
│  │  │  └─ llmJudge.ts
│  │  ├─ report.ts            # aggregation logic (shared by CLI + dashboard)
│  │  └─ cli.ts               # report + learn commands
│  ├─ test/                   # vitest
│  ├─ package.json            # bin: eval-gateway; exports SDK + types
│  └─ tsup.config.ts
└─ apps/dashboard/            # Next.js (App Router)
   └─ app/
```

The dashboard depends on `eval-gateway` (workspace) for the `Trace` type and the
Redis read + aggregation helpers.

## 11. Testing (Vitest, Node 20+)

TDD on the parts that carry risk:
- **gateway.ts** — primary response returned before shadows run; a thrown shadow
  call never rejects the caller; `flush()` awaits all background work; shadow
  errors land in the trace, not production. (Mocked OpenAI client.)
- **evals** — latency, cost extraction + token fallback, jsonValidity,
  llmJudge parsing (incl. malformed judge output).
- **storage.ts** — write/read round-trip against a fake in-memory Redis; expired
  (null) keys dropped on read.
- **report.ts** — aggregation + recommendation heuristic across sample traces.

Lighter/manual coverage: CLI output formatting, `learn`, and the Next.js UI.

Build: `tsup` for the package, `vitest` for tests.

## 12. Environment variables

| Var | Used by | Purpose |
|-----|---------|---------|
| `OPENROUTER_API_KEY` | SDK, CLI (`learn`, judge) | OpenRouter calls |
| `UPSTASH_REDIS_REST_URL` | SDK, CLI, dashboard | Redis endpoint |
| `UPSTASH_REDIS_REST_TOKEN` | SDK, CLI, dashboard | Redis auth |

## 13. Open risks / notes

- Traces contain full prompts in the cloud (ephemeral 72h). Acceptable for MVP;
  redaction is future work.
- Cost accuracy depends on OpenRouter returning `usage.cost`; token fallback is
  approximate.
- The recommendation heuristic is intentionally simple; a real health-gated
  verdict (min samples, thresholds) is future work.
