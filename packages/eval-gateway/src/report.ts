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
