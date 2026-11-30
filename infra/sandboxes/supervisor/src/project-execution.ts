import type Docker from "dockerode";
import {
  type computerHomeStorage,
  computerResourceLimits,
  projectStorageMount,
} from "./computer-spec.js";
import { normalizeWorkspaceRelative } from "./supervisor-logic.js";

export function projectCommandCwd(cwd = ".") {
  if (cwd === "." || cwd === "" || cwd === "/workspace") return "/workspace";
  if (cwd.startsWith("/") && !cwd.startsWith("/workspace/")) {
    throw new Error("Project commands require a working directory inside /workspace");
  }
  const relative = normalizeWorkspaceRelative(cwd.replace(/^\/workspace\//, ""));
  return relative ? `/workspace/${relative}` : "/workspace";
}

export function projectContainerOptions(input: {
  image: string;
  user: string;
  storage: ReturnType<typeof computerHomeStorage>;
  lifetimeMs: number;
}) {
  if (!/^[1-9]\d*:[1-9]\d*$/.test(input.user))
    throw new Error("Project commands require a non-root user");
  return {
    Image: input.image,
    User: input.user,
    Env: ["HOME=/tmp", "DISPLAY=", "LD_PRELOAD="],
    Entrypoint: ["/bin/sleep"],
    // Docker enforces this lifetime even if the supervisor exits mid-command.
    Cmd: [String(Math.ceil(input.lifetimeMs / 1000))],
    WorkingDir: "/workspace",
    Healthcheck: { Test: ["NONE"] },
    HostConfig: {
      AutoRemove: true,
      NetworkMode: "none",
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      Mounts: [projectStorageMount(input.storage)],
      Tmpfs: { "/tmp": "rw,nosuid,nodev,size=64m,mode=1777" },
      LogConfig: { Type: "none", Config: {} },
      ...computerResourceLimits(),
    },
  } satisfies Docker.ContainerCreateOptions;
}
