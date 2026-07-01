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
