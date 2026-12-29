/** `text` cut at the last line break that fits in `max`, ending with `marker`. Pure. */
export function cutAtLine(text: string, max: number, marker: string): string {
  if (text.length <= max) return text;
  const room = Math.max(0, max - marker.length - 1);
  const at = text.lastIndexOf("\n", room);
  return `${text.slice(0, at > 0 ? at : room)}\n${marker}`;
}
