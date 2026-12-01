import { expect, it, vi } from "vitest";
import { retryPublicImagePull } from "./docker-public-pull.mjs";

it("does not retry a registry whose hostname looks like a bundled image name", async () => {
  const run = vi.fn(async () => ({ ok: true, output: "busybox:5000/team/private:latest\n" }));
  const retry = vi.fn();
  const error =
    'error getting credentials - err: exec: "docker-credential-desktop": executable file not found in $PATH';
  await expect(
    retryPublicImagePull(
      error,
      { cwd: process.cwd(), env: {}, imageArgs: ["compose", "config", "--images"] },
      run,
      retry,
    ),
  ).resolves.toBeNull();
  expect(run).toHaveBeenCalledTimes(1);
  expect(retry).not.toHaveBeenCalled();
});
