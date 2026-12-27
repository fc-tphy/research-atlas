// macOS sends a context menu for Control-click even when button is zero.
// Check the starting gesture only. Modifiers may change mid-drag.
export function canStartDrag(event: Pick<PointerEvent, "button" | "ctrlKey" | "isPrimary">) {
  return event.button === 0 && event.isPrimary && !event.ctrlKey;
}
