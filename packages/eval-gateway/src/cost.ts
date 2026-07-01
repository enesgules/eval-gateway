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
