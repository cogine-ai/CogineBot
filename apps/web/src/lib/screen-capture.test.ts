import { afterEach, describe, expect, it, vi } from "vitest";
import { captureFrame, encodeSelection } from "./screen-capture";

function environment() {
  const stop = vi.fn();
  const stream = { getTracks: () => [{ stop }] };
  const getDisplayMedia = vi.fn().mockResolvedValue(stream);
  vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia } });
  const video = { play: vi.fn().mockResolvedValue(undefined), srcObject: null, muted: false };
  vi.stubGlobal("document", { createElement: () => video });
  const close = vi.fn();
  vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue({ width: 200, height: 200, close }));
  return { stop, getDisplayMedia, close, video };
}

afterEach(() => vi.unstubAllGlobals());

describe("one-shot screen capture", () => {
  it("asks for video without audio and stops the source before the preview opens", async () => {
    const { stop, getDisplayMedia, video } = environment();
    const result = await captureFrame(new AbortController().signal);
    expect(getDisplayMedia).toHaveBeenCalledWith({ video: true, audio: false });
    expect(result.width).toBe(200);
    expect(stop).toHaveBeenCalledOnce();
    expect(video.srcObject).toBeNull();
  });

  it("disposes a late grant after closing the dialog", async () => {
    const { stop, video } = environment();
    const controller = new AbortController();
    const frame = captureFrame(controller.signal);
    controller.abort();
    await expect(frame).rejects.toThrow();
    expect(stop).toHaveBeenCalledOnce();
    expect(video.play).not.toHaveBeenCalled();
  });

  it("closes the decoded bitmap if the user cancelled while decoding", async () => {
    const { close, stop } = environment();
    const controller = new AbortController();
    let finish!: () => void;
    const started = new Promise<void>((ready) => {
      vi.stubGlobal(
        "createImageBitmap",
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ close });
            ready();
          }),
      );
    });
    const frame = captureFrame(controller.signal);
    await started;
    controller.abort();
    await expect(frame).rejects.toMatchObject({ name: "AbortError" });
    expect(stop).toHaveBeenCalledOnce();
    finish();
    await Promise.resolve();
    expect(close).toHaveBeenCalledOnce();
  });

  it("stops a broken video track and a stalled first frame", async () => {
    const { stop, video } = environment();
    video.play.mockRejectedValueOnce(new Error("unavailable"));
    await expect(captureFrame(new AbortController().signal)).rejects.toThrow();
    video.play.mockImplementationOnce(() => new Promise(() => {}));
    const controller = new AbortController();
    const frame = captureFrame(controller.signal);
    await Promise.resolve();
    controller.abort();
    await expect(frame).rejects.toThrow();
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it("encodes only the source rectangle as a fresh, scaled PNG", () => {
    const drawImage = vi.fn();
    const canvas = {
      getContext: () => ({ drawImage, fillRect: vi.fn() }),
      toDataURL: vi.fn(() => "data:image/png;base64,AQID"),
    };
    vi.stubGlobal("document", { createElement: () => canvas });
    const source = { width: 5000, height: 2400 } as ImageBitmap;
    const region = { x: 120, y: 50, width: 3840, height: 2160 };
    expect(encodeSelection(source, region)).toBe("AQID");
    expect(drawImage).toHaveBeenCalledWith(source, 120, 50, 3840, 2160, 0, 0, 1920, 1080);
    expect(canvas.toDataURL).toHaveBeenCalledWith("image/png");
    expect(() => encodeSelection(source, { ...region, x: -1 })).toThrow();
  });
});
