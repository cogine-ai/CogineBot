const { ipcRenderer } = require("electron");

// Runs only on the packaged picker document. No privileged API is exposed to the page.
ipcRenderer.once("screen-picker.frame", (_, bytes, host) => {
  const frame = document.getElementById("frame");
  const selection = document.getElementById("selection");
  const tools = document.getElementById("tools");
  const use = document.getElementById("use");
  const cancel = document.getElementById("cancel");
  const zh = navigator.language.startsWith("zh");
  document.documentElement.lang = zh ? "zh-CN" : "en";
  document.getElementById("destination").textContent = host;
  cancel.textContent = zh ? "取消" : "Cancel";
  use.textContent = zh ? "使用选区" : "Use selection";
  const finish = (value) => ipcRenderer.send("screen-picker.result", value);
  let origin;
  let region;

  function draw(event) {
    const x = Math.max(0, Math.min(innerWidth, event.clientX));
    const y = Math.max(0, Math.min(innerHeight, event.clientY));
    let left = Math.min(x, origin.x);
    let top = Math.min(y, origin.y);
    let width = Math.abs(x - origin.x);
    let height = Math.abs(y - origin.y);
    if (width < 3 && height < 3) {
      width = Math.min(440, innerWidth / 3);
      height = Math.min(280, innerHeight / 3);
      left = Math.max(0, Math.min(innerWidth - width, x - width / 2));
      top = Math.max(0, Math.min(innerHeight - height, y - height / 2));
    }
    region =
      width >= 3 && height >= 3
        ? {
            left: left / innerWidth,
            top: top / innerHeight,
            right: (left + width) / innerWidth,
            bottom: (top + height) / innerHeight,
          }
        : null;
    selection.hidden = !region;
    Object.assign(selection.style, {
      left: `${left}px`,
      top: `${top}px`,
      width: `${width}px`,
      height: `${height}px`,
    });
    tools.classList.toggle("top", top + height > innerHeight - 100 && top > 100);
  }

  frame.onpointerdown = (event) => {
    if (!event.isTrusted || event.button !== 0 || !event.isPrimary || origin) return;
    frame.setPointerCapture(event.pointerId);
    origin = { x: event.clientX, y: event.clientY, id: event.pointerId };
    use.disabled = true;
    selection.hidden = true;
    region = null;
  };
  frame.onpointermove = (event) => {
    if (event.isTrusted && origin?.id === event.pointerId) draw(event);
  };
  frame.onpointerup = (event) => {
    if (!event.isTrusted || origin?.id !== event.pointerId) return;
    draw(event);
    origin = undefined;
    use.disabled = !region;
  };
  frame.onpointercancel = () => finish(null);
  cancel.onclick = () => finish(null);
  use.onclick = (event) => {
    if (event.isTrusted && region && !origin) finish(region);
  };
  window.onkeydown = (event) => {
    if (event.key === "Escape") finish(null);
    if (
      event.isTrusted &&
      event.key === "Enter" &&
      !event.repeat &&
      region &&
      !origin &&
      document.activeElement !== cancel
    ) {
      event.preventDefault();
      finish(region);
    }
  };
  const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
  frame.onload = () => {
    URL.revokeObjectURL(url);
    ipcRenderer.send("screen-picker.ready");
  };
  frame.onerror = () => finish(null);
  frame.src = url;
});
