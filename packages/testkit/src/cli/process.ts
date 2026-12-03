import { spawn } from "node:child_process";

export function runProcess(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  { cwd, signal, quiet = false }: { cwd?: string; signal?: AbortSignal; quiet?: boolean } = {},
) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    // Signal pnpm's descendants and let Playwright shut down its own web server.
    const detached = signal !== undefined && process.platform !== "win32";
    const child = spawn(command, args, { cwd, stdio: quiet ? "ignore" : "inherit", env, detached });
    const terminate = () => {
      if (!child.pid) return;
      if (detached) {
        try {
          process.kill(-child.pid, "SIGINT");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") reject(error);
        }
      } else child.kill();
    };
    signal?.addEventListener("abort", terminate, { once: true });
    child.once("error", (error) => {
      signal?.removeEventListener("abort", terminate);
      reject(error);
    });
    child.once("exit", (code) => {
      signal?.removeEventListener("abort", terminate);
      if (signal?.aborted) reject(signal.reason);
      else if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(" ")} exited ${code}`));
    });
  });
}
