import type { ImageEdit, ImagePoint, ThreadSendResult } from "@rakazo/contracts";
import {
  IMAGE_EDIT_LIMIT,
  IMAGE_EDIT_POINT_LIMIT,
  ImageEditsSchema,
  validImageMark,
} from "@rakazo/contracts";
import { useRef, useState } from "react";

export type EditSubmission = {
  clientNonce: string;
  imageHandling: "confirm";
  replyToMessageId: string;
  imageEdit: { artifactId: string; marks: ImageEdit[] };
};

export function extendMark(mark: ImageEdit, next: ImagePoint): ImageEdit {
  if (mark.kind === "box") return { ...mark, points: [mark.points[0]!, next] };
  const last = mark.points.at(-1)!;
  if (mark.kind === "pin" || (last.x === next.x && last.y === next.y)) return mark;
  const points = [...mark.points, next];
  if (points.length > IMAGE_EDIT_POINT_LIMIT) {
    // Drop the least significant bend. Repeated subsampling erases early corners.
    let remove = 1;
    let smallest = Infinity;
    for (let i = 1; i < points.length - 1; i++) {
      const a = points[i - 1]!;
      const b = points[i]!;
      const c = points[i + 1]!;
      const area = Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
      if (area < smallest) {
        smallest = area;
        remove = i;
        if (area === 0) break;
      }
    }
    points.splice(remove, 1);
  }
  return { ...mark, points };
}

export function useImageEdits(initial: ImageEdit[] = []) {
  const [kind, choose] = useState<ImageEdit["kind"]>("box");
  const [marks, setMarks] = useState(initial);
  const [selected, select] = useState(initial.length - 1);
  const [preview, setPreview] = useState<ImageEdit | null>(null);
  const stroke = useRef<ImageEdit | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const attempt = useRef<EditSubmission | null>(null);

  function draw(value: ImageEdit | null) {
    stroke.current = value;
    setPreview(value);
  }

  function start(point: ImagePoint) {
    if (inFlight.current || marks.length >= IMAGE_EDIT_LIMIT || stroke.current) return;
    draw({ kind, points: [point], note: "" });
  }

  function move(point: ImagePoint) {
    if (stroke.current) draw(extendMark(stroke.current, point));
  }

  function finish(point: ImagePoint) {
    if (!stroke.current) return;
    const mark = extendMark(stroke.current, point);
    draw(null);
    if (!validImageMark(mark)) return;
    setMarks([...marks, mark]);
    select(marks.length);
    setError(null);
  }

  function remove(index: number) {
    if (inFlight.current || index < 0) return;
    const remaining = marks.filter((_, i) => i !== index);
    setMarks(remaining);
    select(Math.min(index, remaining.length - 1));
    setError(null);
  }

  function update(index: number, note: string) {
    if (inFlight.current) return;
    setMarks((current) => current.map((mark, i) => (i === index ? { ...mark, note } : mark)));
    setError(null);
  }

  async function send(
    artifactId: string,
    messageId: string,
    newNonce: () => string,
    submit: (input: EditSubmission) => Promise<ThreadSendResult>,
  ) {
    if (inFlight.current || stroke.current) return false;
    const parsed = ImageEditsSchema.safeParse(marks);
    if (!parsed.success) return false;
    const imageEdit = { artifactId, marks: parsed.data };
    if (
      attempt.current?.replyToMessageId !== messageId ||
      JSON.stringify(attempt.current.imageEdit) !== JSON.stringify(imageEdit)
    ) {
      attempt.current = {
        imageEdit,
        replyToMessageId: messageId,
        clientNonce: newNonce(),
        imageHandling: "confirm",
      };
    }
    inFlight.current = true;
    setSending(true);
    setError(null);
    try {
      const sent = await submit(attempt.current);
      if (
        !Number.isSafeInteger(sent?.seq) ||
        sent.seq < 0 ||
        !("runId" in sent) ||
        !sent.runId ||
        !sent.taskId
      )
        throw new Error();
      return sent;
    } catch (err) {
      setError(err ?? new Error());
      return false;
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  }

  const { data } =
    (error as { data?: { reason?: string; imageInputStatus?: string } } | null) ?? {};
  const refusal =
    data?.reason === "image_edit_busy"
      ? "busy"
      : data?.reason === "model_image_input_unsupported"
        ? data.imageInputStatus === "unsupported"
          ? "unsupported"
          : "unknown"
        : null;
  return {
    refusal,
    kind,
    choose,
    marks,
    selected,
    select,
    preview,
    start,
    move,
    finish,
    cancel: () => draw(null),
    remove,
    update,
    send,
    sending,
    error,
    full: marks.length >= IMAGE_EDIT_LIMIT,
    canSend: !sending && !preview && marks.length > 0 && marks.every((mark) => !!mark.note.trim()),
  };
}

export type ImageEditor = ReturnType<typeof useImageEdits>;
