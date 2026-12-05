import type { GuiMessages } from "../i18n";

type MemoryCategoryLabels = GuiMessages["sidebar"]["memoryCategoryLabels"];

/**
 * Category chips shown for memories.
 *
 * `category` is free-form (any string passed to `memory_save`), so this list only drives the
 * picker and the localized labels; unknown values fall back to their raw string.
 */
export const MEMORY_CATEGORIES = [
  "general",
  "architecture",
  "decision",
  "preference",
  "todo",
  "note",
] as const;

export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

function isKnownCategory(value: string): boolean {
  return (MEMORY_CATEGORIES as readonly string[]).includes(value);
}

/**
 * Resolves a display label for a category, falling back to the raw value for custom ones
 * instead of rendering an empty chip.
 */
export function memoryCategoryLabel(category: string, labels: MemoryCategoryLabels): string {
  const value = category.trim() || "general";
  if (isKnownCategory(value)) {
    return labels[value as MemoryCategory] ?? value;
  }
  return value;
}
