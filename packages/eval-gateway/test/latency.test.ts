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
