/**
 * The context's text is data inside our tags (`<project>`, `<context>`): it's escaped so it can't
 * close or open one. The model may copy those entities into what it proposes, so its output is
 * decoded before it's validated and stored. Pure.
 */

export const escapeContextText = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const escapeContextAttribute = (text: string) =>
  escapeContextText(text).replace(/"/g, "&quot;");

/** Every string, deep; only the entities the context makes, `&amp;` last. */
export function unescapeAiOutput(value: unknown): unknown {
  if (typeof value === "string") {
    return value
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, "&");
  }
  if (Array.isArray(value)) return value.map(unescapeAiOutput);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, unescapeAiOutput(v)]),
    );
  }
  return value;
}
