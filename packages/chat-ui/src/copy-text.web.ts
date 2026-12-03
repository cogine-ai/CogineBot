/**
 * Copies by selecting the text in a hidden field, which works in the click that asked for it
 * where the Clipboard API does not exist: a self-hosted server on plain http, for one.
 */
function copyBySelection(text: string): boolean {
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const selection = document.getSelection();
  const anchor = selection?.anchorNode;
  const focus = selection?.focusNode;
  const anchorOffset = selection?.anchorOffset ?? 0;
  const focusOffset = selection?.focusOffset ?? 0;
  const input =
    active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement ? active : null;
  const start = input?.selectionStart;
  const end = input?.selectionEnd;
  const direction = input?.selectionDirection;
  const field = document.createElement("textarea");
  field.value = text;
  field.readOnly = true;
  field.setAttribute("aria-hidden", "true");
  field.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0";
  // Next to the focused control, so a dialog's focus trap lets the selection happen.
  (active?.parentElement ?? document.body).append(field);
  try {
    field.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
    try {
      active?.focus({ preventScroll: true });
      if (anchor?.isConnected && focus?.isConnected) {
        selection?.setBaseAndExtent(anchor, anchorOffset, focus, focusOffset);
      }
      if (input && start != null && end != null) {
        input.setSelectionRange(start, end, direction ?? undefined);
      }
    } catch {
      // Copy and focus handlers can invalidate the saved selection. Keep the copy result.
    }
  }
}

/**
 * Puts text on the clipboard; true once there. Browsers expose the Clipboard API only to secure
 * pages, so its absence is the insecure case.
 */
export async function writeClipboard(
  text: string,
  isCurrent: () => boolean = () => true,
): Promise<boolean> {
  if (!isCurrent()) return false;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return isCurrent() && copyBySelection(text);
    }
  }
  return copyBySelection(text);
}
