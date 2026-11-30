import { describe, expect, it } from "vitest";
import { projectCommandCwd, projectContainerOptions } from "./project-execution.js";

describe("isolated project commands", () => {
  it("mounts only the project's files and starts a bounded unprivileged process", () => {
    const options = projectContainerOptions({
      image: "sha256:test",
      user: "1000:1000",
      storage: { homePath: "/data/project-workspaces/computer/bot" },
      lifetimeMs: 5_000,
    });
    expect(options.HostConfig.Mounts).toEqual([
      { Type: "bind", Source: "/data/project-workspaces/computer/bot", Target: "/workspace" },
    ]);
    expect(options.HostConfig).toMatchObject({
      NetworkMode: "none",
      ReadonlyRootfs: true,
      AutoRemove: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
    });
    expect(options.User).toBe("1000:1000");
    expect(options.Entrypoint).toEqual(["/bin/sleep"]);
    expect(options.Cmd).toEqual(["5"]);
    expect(() =>
      projectContainerOptions({
        image: "sha256:test",
        user: "0:0",
        storage: { homePath: "/data/project" },
        lifetimeMs: 5000,
      }),
    ).toThrow();
  });

  it("preserves the project subpath on a shared Docker data volume", () => {
    const options = projectContainerOptions({
      image: "sha256:test",
      user: "1000:1000",
      lifetimeMs: 1000,
      storage: {
        homePath: "/data/project-workspaces/computer/bot",
        homeVolume: { name: "data", subpath: "project-workspaces/computer/bot" },
      },
    });
    expect(options.HostConfig.Mounts).toEqual([
      {
        Type: "volume",
        Source: "data",
        Target: "/workspace",
        VolumeOptions: { NoCopy: true, Subpath: "project-workspaces/computer/bot" },
      },
    ]);
  });

  it("resolves working directories inside the project", () => {
    expect(projectCommandCwd()).toBe("/workspace");
    expect(projectCommandCwd("ledger-lite")).toBe("/workspace/ledger-lite");
    expect(projectCommandCwd("/workspace/app")).toBe("/workspace/app");
    expect(() => projectCommandCwd("../parent")).toThrow();
    expect(() => projectCommandCwd("/home/rakazo")).toThrow();
  });
});
