import { describe, expect, it } from "vitest";
import { AgentConfigSchema } from "../src/config/types.js";

/**
 * `maxInnerSteps` and `maxToolCallsPerTurn` are *settings*, not built-in ceilings:
 * both default to 0 (unlimited) and are enforced verbatim when a positive value is
 * configured. There is no hidden ceiling of the loop's own.
 */
describe("autonomous turn budgets default to unlimited", () => {
  it("defaults to 0 so AgentLoop applies no built-in tool-call cap", () => {
    const config = AgentConfigSchema.parse({});
    expect(config.maxToolCallsPerTurn).toBe(0);
  });

  it("keeps an explicitly configured positive value", () => {
    const config = AgentConfigSchema.parse({ maxToolCallsPerTurn: 25 });
    expect(config.maxToolCallsPerTurn).toBe(25);
  });

  it("still accepts an explicit 0 for unlimited", () => {
    const config = AgentConfigSchema.parse({ maxToolCallsPerTurn: 0 });
    expect(config.maxToolCallsPerTurn).toBe(0);
  });

  it("defaults sub-agent tool-call limits to 0 as well", () => {
    const config = AgentConfigSchema.parse({});
    expect(config.subAgents.defaultMaxToolCallsPerTurn).toBe(0);
  });

  it("defaults maxInnerSteps to 0 so AgentLoop applies no built-in step cap", () => {
    const config = AgentConfigSchema.parse({});
    expect(config.maxInnerSteps).toBe(0);
  });

  it("keeps an explicitly configured step limit", () => {
    const config = AgentConfigSchema.parse({ maxInnerSteps: 12 });
    expect(config.maxInnerSteps).toBe(12);
  });

  it("defaults sub-agent step limits to 0 as well", () => {
    const config = AgentConfigSchema.parse({});
    expect(config.subAgents.defaultMaxInnerSteps).toBe(0);
  });
});
