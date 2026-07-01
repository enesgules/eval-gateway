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
