import { describe, expect, test } from "bun:test";
import { runtimeProblem } from "../../src/platform/runtime";

describe("runtimeProblem", () => {
  test("accepts the runtimes the bundle runs on", () => {
    expect(runtimeProblem({ node: "24.15.0" })).toBeUndefined();
    expect(runtimeProblem({ node: "24.24.0" })).toBeUndefined();
    expect(runtimeProblem({ node: "25.7.0" })).toBeUndefined();
    expect(runtimeProblem({ node: "26.1.0" })).toBeUndefined();
    expect(runtimeProblem({ node: "27.0.0" })).toBeUndefined();
    expect(runtimeProblem({ bun: "1.4.0" })).toBeUndefined();
    expect(runtimeProblem({ bun: "1.4.5", node: "22.0.0" })).toBeUndefined();
    expect(runtimeProblem(process.versions)).toBeUndefined();
  });

  test("names the runtime that is too old, unknown or missing", () => {
    expect(runtimeProblem({ node: "24.14.9" })).toContain("this is Node 24.14.9");
    expect(runtimeProblem({ node: "25.3.0" })).toContain("this is Node 25.3.0");
    expect(runtimeProblem({ node: "22.13.0" })).toContain("this is Node 22.13.0");
    expect(runtimeProblem({ bun: "1.3.9" })).toContain("this is Bun 1.3.9");
    expect(runtimeProblem({})).toContain("an unknown runtime");
    expect(runtimeProblem({ node: "24.14.9" })).toContain("needs Node 24.15 or later, or Node 25.7 or later, or Bun 1.4 or later");
  });

  test("malformed versions are not silently accepted, prefixed ones are", () => {
    expect(runtimeProblem({ node: "24.x.0" })).toBeDefined();
    expect(runtimeProblem({ node: "v24.15.0" })).toBeUndefined();
    expect(runtimeProblem({ node: "v25.7.0" })).toBeUndefined();
    expect(runtimeProblem({ bun: "1.4.5-nightly.1" })).toBeUndefined();
  });
});
