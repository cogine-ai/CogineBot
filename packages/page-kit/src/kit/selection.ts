/** Keep the selection inside the sandbox. The host opens an editor only after a click. */
export function installPageSelection(host: HTMLElement, label: string) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "rk-button rk-cite";
  button.dataset.variant = "primary";
  button.textContent = label;
  button.hidden = true;
  document.body.append(button);
  let dragging = false;

  function passage() {
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    if (!host.contains(range.commonAncestorContainer)) return;
    const start = range.startContainer;
    const element = start instanceof Element ? start : start.parentElement;
    if (element?.closest("input, textarea, [contenteditable]")) return;
    const text = selection.toString().replace(/\s+/g, " ").trim();
    if (!text) return;
    return { text, range, element };
  }

  function update() {
    const rect = dragging ? undefined : passage()?.range.getBoundingClientRect();
    const inset =
      Number.parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue("--rk-bottom-inset"),
      ) || 0;
    const bottom = window.innerHeight - inset;
    button.hidden = !rect?.width || rect.bottom <= 0 || rect.top >= bottom;
    if (!rect || button.hidden) return;
    const { offsetWidth: width, offsetHeight: height } = button;
    const x = rect.left + (rect.width - width) / 2;
    const y = rect.top > height + 8 ? rect.top - height - 8 : rect.bottom + 8;
    button.style.left = `${Math.max(8, Math.min(x, window.innerWidth - width - 8))}px`;
    button.style.top = `${Math.max(8, Math.min(y, bottom - height - 8))}px`;
  }

  button.addEventListener("pointerdown", (event) => event.preventDefault());
  button.addEventListener("click", () => {
    const hit = passage();
    if (!hit) return;
    const section =
      hit.element?.closest("section")?.querySelector(".rk-section-head .rk-heading")?.textContent ??
      "";
    window.parent?.postMessage(
      {
        type: "rakazo-page:cite",
        text: hit.text.length > 1200 ? `${hit.text.slice(0, 1199)}…` : hit.text,
        section: section.trim().slice(0, 100),
      },
      "*",
    );
    window.getSelection()?.removeAllRanges();
    button.hidden = true;
  });
  document.addEventListener("pointerdown", (event) => {
    if (event.target !== button) {
      dragging = true;
      button.hidden = true;
    }
  });
  const release = () => {
    dragging = false;
    update();
  };
  document.addEventListener("pointerup", release);
  document.addEventListener("pointercancel", release);
  document.addEventListener("selectionchange", update);
  window.addEventListener("scroll", update, true);
  window.addEventListener("resize", update);
}
