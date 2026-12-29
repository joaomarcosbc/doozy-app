/** What the brain skeleton's templates are filled with (T3.7). Everything else is fixed text. */
export interface BrainTemplateContext {
  /** The project's name, as in Doozy. */
  name: string;
  /** The project's key (`ABC`). */
  key: string;
  /** `dd/mm/aaaa`, in America/Sao_Paulo. */
  date: string;
  /** The brain repo, `owner/name`. */
  brainRepo: string;
  /** The project's app repo, if it has one. */
  appRepo: string | null;
}

/** One line of plain text: no line breaks, no runs of spaces. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Inline code that survives a backtick in the text. */
export function code(text: string): string {
  const value = oneLine(text);
  return value.includes("`") ? `\`\` ${value} \`\`` : `\`${value}\``;
}
