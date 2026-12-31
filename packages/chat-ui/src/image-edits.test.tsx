// @vitest-environment jsdom

import type { ImageEdit, ThreadSendResult } from "@rakazo/contracts";
import { IMAGE_EDIT_LIMIT, IMAGE_EDIT_POINT_LIMIT, ImageEditsSchema } from "@rakazo/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditSubmission, ImageEditor } from "./image-edits.js";
import { extendMark, useImageEdits } from "./image-edits.js";

const a = { x: 0, y: 0 };
const b = { x: 500, y: 500 };
const pin: ImageEdit = { kind: "pin", points: [a], note: "Remove" };
let editor: ImageEditor;
let root: ReturnType<typeof createRoot>;
function Editor({ initial }: { initial: ImageEdit[] }) {
  editor = useImageEdits(initial);
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe("image edit gestures", () => {
  it("ignores clicks and cancelled drags, selects a finished region and requires a note", async () => {
    await act(async () => root.render(<Editor initial={[]} />));
    act(() => {
      editor.start(a);
      editor.finish(a);
    });
    act(() => {
      editor.start(a);
      editor.cancel();
      editor.finish(b);
    });
    expect(editor.marks).toHaveLength(0);
    act(() => {
      editor.start(b);
      editor.finish(a);
    });
    expect(editor.marks).toEqual([{ kind: "box", points: [b, a], note: "" }]);
    expect(editor.selected).toBe(0);
    act(() => editor.update(0, "  "));
    expect(editor.canSend).toBe(false);
    act(() => editor.update(0, "Lighten"));
    expect(editor.canSend).toBe(true);
    act(() => editor.remove(0));
    expect(editor.canSend).toBe(false);
    expect(editor.selected).toBe(-1);
  });

  it("stops at the edit limit and reopens a slot after removal", async () => {
    const initial = Array<ImageEdit>(IMAGE_EDIT_LIMIT).fill(pin);
    await act(async () => root.render(<Editor initial={initial} />));
    act(() => {
      editor.start(a);
      editor.finish(b);
    });
    expect(editor.marks).toHaveLength(IMAGE_EDIT_LIMIT);
    act(() => {
      editor.choose("pin");
      editor.remove(0);
    });
    act(() => {
      editor.start(b);
      editor.finish(a);
    });
    expect(editor.marks.at(-1)).toEqual({ kind: "pin", points: [b], note: "" });
    expect(initial.at(-1)).toEqual(pin);
  });

  it("retains corners and endpoints when limiting a long stroke", () => {
    const corner = { x: 100, y: 500 };
    let mark: ImageEdit = { kind: "stroke", points: [a, corner], note: "Remove line" };
    for (let x = 101; x <= 1000; x++) mark = extendMark(mark, { x, y: 500 });
    expect(mark.points.length).toBeLessThanOrEqual(IMAGE_EDIT_POINT_LIMIT);
    expect(mark.points[0]).toEqual(a);
    expect(mark.points).toContainEqual(corner);
    expect(mark.points.at(-1)).toEqual({ x: 1000, y: 500 });
    expect(ImageEditsSchema.safeParse([mark]).success).toBe(true);
  });
});

it.each([
  { data: { reason: "image_edit_busy" }, refusal: "busy" },
  {
    data: { reason: "model_image_input_unsupported", imageInputStatus: "unsupported" },
    refusal: "unsupported",
  },
  {
    data: { reason: "model_image_input_unsupported", imageInputStatus: "unknown" },
    refusal: "unknown",
  },
])("keeps the draft and reports a $refusal refusal", async ({ data, refusal }) => {
  await act(async () => root.render(<Editor initial={[pin]} />));
  await act(async () => {
    expect(
      await editor.send(
        "art",
        "msg",
        () => "nonce",
        () => Promise.reject({ data }),
      ),
    ).toBe(false);
  });
  expect(editor.refusal).toBe(refusal);
  expect(editor.marks).toEqual([pin]);
  expect(editor.canSend).toBe(true);
});

it("does not treat a missing task receipt as delivery", async () => {
  await act(async () => root.render(<Editor initial={[pin]} />));
  await act(async () => {
    expect(
      await editor.send(
        "art",
        "msg",
        () => "nonce",
        async () => ({ seq: 1, modelRequired: true }),
      ),
    ).toBe(false);
  });
  expect(editor.error).toBeInstanceOf(Error);
  expect(editor.canSend).toBe(true);
});

it("keeps marks after failure and retries only an unchanged submission with the same nonce", async () => {
  await act(async () => root.render(<Editor initial={[pin]} />));
  const newId = vi.fn().mockReturnValueOnce("n1").mockReturnValueOnce("n2");
  const submit = vi
    .fn<(input: EditSubmission) => Promise<ThreadSendResult>>()
    .mockRejectedValueOnce(new Error("offline"))
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({ seq: 2, runId: "run", taskId: "task" });
  const send = () => editor.send("art", "msg", newId, submit);
  await act(async () => {
    const first = send();
    editor.remove(0);
    expect(await send()).toBe(false);
    expect(await first).toBe(false);
  });
  expect(editor.marks).toEqual([pin]);
  expect(editor.error).toBeInstanceOf(Error);
  expect(editor.canSend).toBe(true);
  await act(async () => {
    expect(await send()).toBe(false);
  });
  act(() => editor.update(0, "  Move  "));
  await act(async () => {
    expect(await send()).toMatchObject({ seq: 2 });
  });
  expect(submit.mock.calls.map(([v]) => v.clientNonce)).toEqual(["n1", "n1", "n2"]);
  expect(submit).toHaveBeenLastCalledWith({
    imageEdit: { artifactId: "art", marks: [{ ...pin, note: "Move" }] },
    replyToMessageId: "msg",
    imageHandling: "confirm",
    clientNonce: "n2",
  });
});
