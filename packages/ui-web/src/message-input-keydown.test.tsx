// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageInput } from "./message-input.js";

describe("MessageInput keyboard send contract", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    if (typeof globalThis.ResizeObserver === "undefined") {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("does not submit on Enter when a parent onKeyDown handler calls preventDefault (B08)", async () => {
    const onSend = vi.fn();
    let suppressEnter = true;

    await act(async () => {
      root.render(
        <MessageInput
          value="@chi"
          onChange={() => {}}
          onKeyDown={(event) => {
            if (suppressEnter && event.key === "Enter") {
              event.preventDefault();
            }
          }}
          onSend={onSend}
        />,
      );
    });

    const textarea = container.querySelector("textarea");
    expect(textarea).not.toBeNull();

    // Mention/command popover handles Enter via preventDefault -> must NOT send incomplete text.
    await act(async () => {
      textarea!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(onSend).not.toHaveBeenCalled();

    // Once popover is closed and Enter is not prevented -> plain Enter MUST call onSend once.
    suppressEnter = false;
    await act(async () => {
      textarea!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
    });
    expect(onSend).toHaveBeenCalledTimes(1);
  });
});
