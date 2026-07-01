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
  const rawOnError = config.onError ?? ((e) => console.warn("[eval-gateway]", e));
  const onError = (err: unknown) => {
    try { rawOnError(err); } catch { /* onError must never throw */ }
  };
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
