import { spawn } from "node:child_process";

export function runProcess(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  {
    cwd,
    signal,
    quiet = false,
    buffered = false,
  }: { cwd?: string; signal?: AbortSignal; quiet?: boolean; buffered?: boolean } = {},
) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    // Signal pnpm's descendants and let Playwright shut down its own web server.
    const detached = signal !== undefined && process.platform !== "win32";
    const child = spawn(command, args, {
      cwd,
      stdio: quiet ? "ignore" : buffered ? ["ignore", "pipe", "pipe"] : "inherit",
      env,
      detached,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    if (buffered && !quiet) {
      child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    }
    const flushBuffered = () => {
      if (!buffered || quiet) return;
      if (stdout.length) process.stdout.write(Buffer.concat(stdout));
      if (stderr.length) process.stderr.write(Buffer.concat(stderr));
    };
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
      flushBuffered();
      reject(error);
    });
    const completionEvent = buffered && !quiet ? "close" : "exit";
    child.once(completionEvent, (code) => {
      signal?.removeEventListener("abort", terminate);
      flushBuffered();
      if (signal?.aborted) reject(signal.reason);
      else if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(" ")} exited ${code}`));
    });
  });
}
