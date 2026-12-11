function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function firstConfiguredModel(models: unknown): string | undefined {
  if (!Array.isArray(models)) return undefined;
  for (const entry of models) {
    if (typeof entry === "string" && entry.trim()) {
      return entry.trim();
    }
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const id = (entry as Record<string, unknown>).id;
      if (typeof id === "string" && id.trim()) {
        return id.trim();
      }
    }
  }
  return undefined;
}

/**
 * Resolves the model to prefill when switching the default provider:
 * explicit provider `defaultModel` first, then the provider's first configured model.
 */
export function resolveProviderDefaultModel(
  providerConfig: Record<string, unknown> | undefined,
): string | undefined {
  const direct = providerConfig?.defaultModel;
  if (typeof direct === "string" && direct.trim()) {
    return direct.trim();
  }
  return firstConfiguredModel(providerConfig?.models);
}

/**
 * Merges a provider entry from the effective (global + project) config with the
 * current settings draft, so unsaved provider edits are respected.
 */
export function resolveDefaultModelForProvider(
  providerName: string,
  effectiveConfig: Record<string, unknown>,
  draftConfig: Record<string, unknown>,
): string | undefined {
  const effectiveProvider = asRecord(asRecord(effectiveConfig.providers)[providerName]);
  const draftProvider = asRecord(asRecord(draftConfig.providers)[providerName]);
  return resolveProviderDefaultModel({ ...effectiveProvider, ...draftProvider });
}
