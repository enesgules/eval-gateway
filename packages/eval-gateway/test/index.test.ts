import { describe, it, expect, vi, beforeEach } from "vitest";
import { createEvalGateway } from "../src/index.js";

vi.mock("@upstash/redis", () => {
  return {
    Redis: vi.fn().mockImplementation(() => ({
      set: vi.fn(),
      zadd: vi.fn(),
      expire: vi.fn(),
      zrange: vi.fn(),
      mget: vi.fn(),
    })),
  };
});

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
