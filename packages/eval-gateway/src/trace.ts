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
