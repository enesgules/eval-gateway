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
