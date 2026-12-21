/**
 * Whether a global shortcut should leave a key alone (client-only): typing in a field, a card
 * being dragged with the keyboard (the board marks itself `data-dragging`; dnd-kit listens on
 * the whole document), or a dialog or menu open on screen. Pages Next keeps mounted but hidden
 * don't count.
 */
export function keyboardIsBusy(target: EventTarget | null): boolean {
  const el = target instanceof HTMLElement ? target : null;
  if (el && (el.isContentEditable || el.closest("input, textarea, select"))) return true;
  const open = document.querySelectorAll(
    "[role=dialog], [role=alertdialog], [role=menu], [data-dragging]",
  );
  return [...open].some((node) => node.checkVisibility());
}

/** Composing text (IME). Safari fires the committing keydown with `isComposing` false, keyCode 229. */
export function isComposing(e: KeyboardEvent): boolean {
  return e.isComposing || e.keyCode === 229;
}

/** A plain key press a shortcut may take: no Ctrl/⌘/Alt, not repeating, not composing (IME). */
export function isPlainKey(e: KeyboardEvent): boolean {
  return (
    !e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat && !isComposing(e) && !e.defaultPrevented
  );
}
