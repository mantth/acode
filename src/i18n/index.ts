export const LOCALES = ["en", "zh"] as const;
export type Locale = (typeof LOCALES)[number];

/**
 * Normalizes a user-supplied locale string (CLI flag, env var, slash command, browser lang)
 * into a supported Locale ("en" | "zh"). Returns undefined if unrecognized.
 */
export function normalizeLocale(input?: string | null): Locale | undefined {
  if (!input) return undefined;
  const cleaned = input.trim().toLowerCase().replace(/_/g, "-");
  if (!cleaned) return undefined;
  if (
    cleaned === "zh" ||
    cleaned.startsWith("zh-") ||
    cleaned === "cn" ||
    cleaned === "chinese" ||
    cleaned === "中文"
  ) {
    return "zh";
  }
  if (
    cleaned === "en" ||
    cleaned.startsWith("en-") ||
    cleaned === "english" ||
    cleaned === "英文"
  ) {
    return "en";
  }
  return undefined;
}

export function toggleLocale(locale: Locale): Locale {
  return locale === "zh" ? "en" : "zh";
}

export function localeDisplayName(locale: Locale, uiLocale: Locale = locale): string {
  if (uiLocale === "zh") {
    return locale === "zh" ? "中文 (zh)" : "English (en)";
  }
  return locale === "zh" ? "Chinese (zh)" : "English (en)";
}

export function getCommandDescription(
  cmd: { description: string; descriptionI18n?: Partial<Record<Locale, string>> },
  locale: Locale,
): string {
  return cmd.descriptionI18n?.[locale] ?? cmd.description;
}

export function pickText<T>(locale: Locale, en: T, zh: T): T {
  return locale === "zh" ? zh : en;
}
