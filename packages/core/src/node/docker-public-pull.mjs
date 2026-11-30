import { mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

const MISSING_HELPER =
  /error getting credentials - err: exec: "docker-credential-[^"\r\n]+": executable file not found in (?:\$PATH|%PATH%)/;
const PUBLIC_IMAGE =
  /^(?:ghcr\.io\/cogine-ai\/coginebot\/(?:app|computer|updater)|(?:(?:docker\.io|index\.docker\.io)\/)?(?:library\/)?(?:busybox|postgres))(?::[\w][\w.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;
const COMPOSE_PLUGIN =
  '{{range .ClientInfo.Plugins}}{{if eq .Name "compose"}}{{.Path}}{{end}}{{end}}';

/**
 * Retry known public images with a fresh config. Docker resolves the endpoint and plugin
 * using the original config, but this code never reads or copies its contents.
 */
export async function retryPublicImagePull(output, options, run, retry) {
  if (!MISSING_HELPER.test(output) || options.signal?.aborted) return null;
  const { cwd, env, imageArgs, imagesFromOutput, signal } = options;
  let directory;
  try {
    const images = await run(imageArgs);
    if (!images.ok || signal?.aborted) return null;
    const refs = imagesFromOutput
      ? imagesFromOutput(images.output)
      : images.output.trim().split(/\s+/);
    if (!refs.length || !refs.every((ref) => PUBLIC_IMAGE.test(ref))) {
      return null;
    }

    const context = await run(["context", "show"]);
    const plugin = await run(["info", "--format", COMPOSE_PLUGIN]);
    const contextName = context.output.trim();
    const pluginPath = plugin.output.trim();
    if (
      !context.ok ||
      !/^[\w.-]+$/.test(contextName) ||
      !plugin.ok ||
      !path.isAbsolute(pluginPath) ||
      /[\r\n]/.test(pluginPath) ||
      signal?.aborted
    ) {
      return null;
    }

    const home = (process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir();
    const source = path.resolve(cwd, env.DOCKER_CONFIG || path.join(home, ".docker"));
    directory = await mkdtemp(path.join(tmpdir(), "coginebot-docker-"));
    if (contextName !== "default") {
      const contexts = path.join(source, "contexts");
      if (!(await stat(contexts)).isDirectory()) return null;
      await symlink(
        contexts,
        path.join(directory, "contexts"),
        process.platform === "win32" ? "junction" : "dir",
      );
    }
    const config = {
      currentContext: contextName,
      cliPluginsExtraDirs: [path.dirname(pluginPath)],
      // An empty login record disables Docker's automatic native helper discovery.
      auths: { "https://index.docker.io/v1/": {} },
    };
    await writeFile(path.join(directory, "config.json"), JSON.stringify(config), { mode: 0o600 });
    if (signal?.aborted) return null;
    return await retry({
      DOCKER_CONFIG: directory,
      DOCKER_CERT_PATH: env.DOCKER_CERT_PATH || source,
    });
  } catch {
    return null;
  } finally {
    // A cleanup failure must not discard the pull result or bypass updater rollback.
    if (directory !== undefined)
      await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}
