import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { RunDocker } from "./docker-cli.js";
import { dockerSpawnEnv } from "./docker-cli.js";

const roles = ["app", "computer", "postgres", "busybox"] as const;
const checksum = /^[a-f0-9]{64}$/;

interface BundleManifest {
  tag: string;
  archiveSha256: string;
  images: Record<(typeof roles)[number], string>;
}

export async function readBundleManifest(resources: string): Promise<BundleManifest> {
  const data = JSON.parse(await readFile(path.join(resources, "manifest.json"), "utf8"));
  if (
    data?.format !== 1 ||
    data.platform !== "linux/arm64" ||
    !/^offline-[a-f0-9]{16}$/.test(data.tag) ||
    !checksum.test(data.archiveSha256) ||
    !roles.every((role) => /^sha256:[a-f0-9]{64}$/.test(data.images?.[role]))
  )
    throw new Error("Invalid bundled runtime manifest.");
  return data;
}

/** Each installation owns its Docker socket, CLI configuration and persistent VM disk. */
export class BundledRuntime {
  readonly binary: string;
  readonly env: NodeJS.ProcessEnv;
  readonly composeEnv: Record<string, string>;
  private readonly colimaHome: string;
  private readonly configDir: string;
  private readonly bin: string;

  constructor(
    private readonly resources: string,
    private readonly home: string,
    readonly manifest: BundleManifest,
    environment: NodeJS.ProcessEnv,
  ) {
    this.bin = path.join(resources, "bin");
    this.binary = path.join(this.bin, "docker");
    this.colimaHome = path.join(home, "c");
    this.configDir = path.join(home, "docker");
    this.env = {
      HOME: environment.HOME,
      TMPDIR: environment.TMPDIR,
      LANG: environment.LANG,
      PATH: [this.bin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
      DOCKER_HOST: `unix://${path.join(this.colimaHome, "full", "docker.sock")}`,
      DOCKER_CONFIG: this.configDir,
    };
    this.composeEnv = {
      RAKAZO_IMAGE: "coginebot-bundled/app",
      RAKAZO_COMPUTER_IMAGE: "coginebot-bundled/computer",
      RAKAZO_COMPUTER_IMAGE_POLICY: "never",
      POSTGRES_IMAGE: this.ref("postgres"),
      BUSYBOX_IMAGE: this.ref("busybox"),
      MODEL_LIVE_CATALOG_ENABLED: "false",
    };
  }

  private ref(role: (typeof roles)[number]) {
    return `coginebot-bundled/${role}:${this.manifest.tag}`;
  }

  private colima(run: RunDocker, args: string[], signal?: AbortSignal) {
    return run(path.join(this.bin, "colima"), args, {
      cwd: this.home,
      signal,
      timeoutMs: 10 * 60_000,
      env: dockerSpawnEnv("darwin", this.env, this.binary, {
        COLIMA_HOME: this.colimaHome,
        COLIMA_CACHE_HOME: path.join(this.home, "cache"),
        LIMA_HOME: path.join(this.colimaHome, "_lima"),
        LIMA_SHARE_DIR: path.join(this.resources, "share", "lima"),
        XDG_CACHE_HOME: path.join(this.home, "cache"),
      }),
    });
  }

  async prepare(run: RunDocker, signal: AbortSignal) {
    const limaConfig = path.join(this.colimaHome, "_lima", "_config");
    for (const dir of [limaConfig, this.configDir, path.join(this.home, "cache")]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }
    // Keep wildcard listeners inside the guest. Compose publishes the UI on loopback.
    const localForwards = ["tcp", "udp"].map((proto) => ({
      guestIP: "0.0.0.0",
      guestIPMustBeZero: true,
      guestPortRange: [1, 65535],
      ignore: true,
      proto,
    }));
    await writeFile(
      path.join(limaConfig, "override.yaml"),
      JSON.stringify({ portForwards: localForwards }),
      { mode: 0o600 },
    );
    await writeFile(
      path.join(this.configDir, "config.json"),
      JSON.stringify({ cliPluginsExtraDirs: [this.bin] }),
      { mode: 0o600 },
    );
    const status = await this.colima(run, ["status", "full"], signal);
    signal.throwIfAborted();
    if (status.code === 0) return this.ensureImages(run, signal);
    try {
      await this.startVm(run, signal);
      await this.ensureImages(run, signal);
    } catch (error) {
      // Use a fresh command even if first launch was cancelled after starting the guest.
      await this.stop(run).catch(() => false);
      throw error;
    }
  }

  private async startVm(run: RunDocker, signal: AbortSignal) {
    const engine = await this.colima(
      run,
      [
        "start",
        "full",
        "--vm-type=vz",
        "--runtime=docker",
        "--arch=aarch64",
        "--cpus=2",
        "--memory=4",
        "--disk=32",
        "--root-disk=10",
        "--mount=none",
        "--activate=false",
        "--ssh-config=false",
        "--ssh-agent=false",
        "--template=false",
        "--binfmt=false",
        "--port-forwarder=grpc",
        "--disk-image",
        path.join(this.resources, "guest.raw.gz"),
      ],
      signal,
    );
    if (engine.code !== 0) throw new Error("Could not start the bundled virtual machine.");
  }

  private async ensureImages(run: RunDocker, signal: AbortSignal) {
    const options = {
      cwd: this.home,
      env: dockerSpawnEnv("darwin", this.env, this.binary),
      signal,
      timeoutMs: 10 * 60_000,
    };
    const imagesMatch = async () => {
      const result = await run(
        this.binary,
        [
          "image",
          "inspect",
          "--format",
          "{{.Descriptor.digest}}",
          ...roles.map((role) => this.ref(role)),
        ],
        options,
      );
      return (
        result.code === 0 &&
        result.stdout.trim() === roles.map((role) => this.manifest.images[role]).join("\n")
      );
    };
    if (await imagesMatch()) return;
    const archive = path.join(this.resources, "images.tar");
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(archive, { signal })) hash.update(chunk);
    if (hash.digest("hex") !== this.manifest.archiveSha256)
      throw new Error("The bundled image archive failed verification.");
    const loaded = await run(this.binary, ["image", "load", "--input", archive], options);
    if (loaded.code !== 0 || !(await imagesMatch()))
      throw new Error("Could not import the bundled images.");
  }

  async stop(run: RunDocker) {
    return (await this.colima(run, ["stop", "full"])).code === 0;
  }
}
