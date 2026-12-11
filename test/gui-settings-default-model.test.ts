import { describe, expect, it } from "vitest";
import {
  resolveDefaultModelForProvider,
  resolveProviderDefaultModel,
} from "../ui/gui/src/utils/provider-default-model.js";

describe("settings default-provider model prefill", () => {
  it("prefers the provider's explicit defaultModel", () => {
    expect(
      resolveProviderDefaultModel({
        defaultModel: " deepseek-v4.1-flash ",
        models: ["deepseek-v4-pro"],
      }),
    ).toBe("deepseek-v4.1-flash");
  });

  it("falls back to the first configured model, including object entries", () => {
    expect(resolveProviderDefaultModel({ models: ["m1", "m2"] })).toBe("m1");
    expect(resolveProviderDefaultModel({ models: [{ id: "m3", label: "Model 3" }] })).toBe("m3");
  });

  it("returns undefined when the provider exposes no model information", () => {
    expect(resolveProviderDefaultModel({})).toBeUndefined();
    expect(resolveProviderDefaultModel(undefined)).toBeUndefined();
  });

  it("merges effective provider config with unsaved draft edits", () => {
    const effective = {
      providers: {
        deepseek: { defaultModel: "deepseek-chat" },
        opencode: { defaultModel: "from-effective" },
      },
    };

    expect(resolveDefaultModelForProvider("deepseek", effective, {})).toBe("deepseek-chat");
    expect(
      resolveDefaultModelForProvider("opencode", effective, {
        providers: { opencode: { defaultModel: "from-draft" } },
      }),
    ).toBe("from-draft");
    expect(
      resolveDefaultModelForProvider("opencode", effective, {
        providers: { opencode: { models: ["first-model"] } },
      }),
    ).toBe("from-effective");
    expect(
      resolveDefaultModelForProvider(
        "opencode",
        { providers: { opencode: {} } },
        { providers: { opencode: { models: ["first-model"] } } },
      ),
    ).toBe("first-model");
    expect(resolveDefaultModelForProvider("missing", effective, {})).toBeUndefined();
  });
});
