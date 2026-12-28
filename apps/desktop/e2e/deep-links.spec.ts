import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { createServer as createHttpServer } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { ElectronApplication, Page } from "@playwright/test";
import { _electron as electron, expect, test } from "@playwright/test";
import { LOCAL_T3_OAUTH_POPUP_NAME } from "@rakazo/contracts/connection-popup";
import { build, Platform } from "electron-builder";
import type { ViteDevServer } from "vite";
import { createServer } from "vite";
import { developmentBuildConfiguration } from "../src/development-build.js";
import { closePendingApplications } from "./application-teardown.js";
import { nativeDialogCandidates, visibleNativeDialogs } from "./native-dialogs.js";
import { isNativeWindowVisible } from "./window-visibility.js";

// Native OS associations belong only to this disposable Linux CI session.
test.skip(
  process.platform !== "linux" ||
    process.env.GITHUB_ACTIONS !== "true" ||
    !process.env.COGINEBOT_PROTOCOL_TEST_ROOT,
  "Requires the isolated Linux CI desktop session",
);
test.describe.configure({ mode: "serial", timeout: 120_000 });

const exec = promisify(execFile);
const desktop = path.resolve(import.meta.dirname, "..");
const screenshotRoot = path.join(desktop, "e2e/screenshots");
const title = "CogineBot Console fixture";
const apps = new Set<ElectronApplication>();
const pendingLaunches = new Set<Promise<ElectronApplication>>();
const applicationErrors = new Map<ElectronApplication, string>();
const dispatches: ReturnType<typeof spawn>[] = [];
let root: string;
let env: Record<string, string>;
let vite: ViteDevServer;
let origin: string;
let devExecutable: string;
let productionExecutable: string;
let developmentProfile: string;
let mounted = 0;
let documentRequests = 0;
let failureMode: "ready" | "failed" | "hold" | "redirect" | "stall" = "ready";
let redirectTarget = "";
let releaseFailedDocument: (() => void) | undefined;
const stalledResponses = new Set<ServerResponse>();
let stalledDocuments = 0;
let cancelledDocuments = 0;

async function nativeWindowList(details = false) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await exec("wmctrl", [details ? "-lp" : "-l"]);
    } catch (error) {
      // A window can disappear between wmctrl's enumeration and property read.
      // Retry that X11 race without treating an incomplete list as an empty one.
      const failure = error as { stderr?: string };
      if (attempt >= 2 || !failure.stderr?.includes("BadWindow (invalid Window parameter)"))
        throw error;
    }
  }
}

async function nativeWindows(windowTitle = title) {
  const { stdout } = await nativeWindowList(true);
  return stdout
    .split("\n")
    .map((line) => /^(\S+)\s+\S+\s+(\d+)\s+\S+\s+(.*)$/.exec(line))
    .filter((match) => match?.[3] === windowTitle)
    .map((match) => ({ id: match![1]!, pid: Number(match![2]) }));
}

function dispatch(url: string) {
  const child = spawn("xdg-open", [url], { env, stdio: ["ignore", "pipe", "pipe"] });
  dispatches.push(child);
  let error = "";
  child.on("error", (value) => {
    error += value.message;
  });
  child.stderr?.on("data", (chunk) => {
    error = (error + chunk).slice(-16_384);
  });
  child.stdout?.resume();
  return async () => {
    await expect
      .poll(() => ({ code: child.exitCode, error: child.exitCode === 0 ? "" : error }))
      .toEqual({ code: 0, error: "" });
  };
}

async function launch(executablePath: string) {
  const starting = electron.launch({
    executablePath,
    env,
    args: ["--no-sandbox"],
    timeout: 60_000,
  });
  pendingLaunches.add(starting);
  try {
    const app = await starting;
    apps.add(app);
    applicationErrors.set(app, "");
    app.process().stderr?.on("data", (chunk) => {
      applicationErrors.set(app, `${applicationErrors.get(app)}${chunk}`.slice(-16_384));
    });
    return app;
  } finally {
    pendingLaunches.delete(starting);
  }
}

async function consoleWindow(app: ElectronApplication): Promise<Page> {
  let window: Page | undefined;
  await expect
    .poll(async () => {
      for (const page of app.windows()) {
        if (!page.url().startsWith(`${origin}/`)) continue;
        if (
          (await isNativeWindowVisible(app, page)) &&
          (await page.getByRole("heading", { name: "Console fixture" }).isVisible())
        ) {
          window = page;
          return true;
        }
      }
      return false;
    })
    .toBe(true);
  await expect(window!.getByRole("heading", { name: "Console fixture" })).toBeVisible();
  return window!;
}

async function close(app: ElectronApplication) {
  const process = app.process();
  if (process.exitCode === null && process.signalCode === null) {
    try {
      await app.close();
    } catch (error) {
      // Dismissing a native failure dialog can close the protocol channel just
      // before Node reports the launcher's exit. Never lose a live process.
      if (process.exitCode === null && process.signalCode === null) {
        try {
          await once(process, "exit", { signal: AbortSignal.timeout(2_000) });
        } catch {
          throw error;
        }
      }
    }
  }
  apps.delete(app);
}

async function closeNativeWindow() {
  for (const window of await nativeWindows()) await exec("wmctrl", ["-ic", window.id]);
  await expect.poll(async () => (await nativeWindows()).length).toBe(0);
}

async function nativeDialogs(windowTitle?: string, applicationPid?: number) {
  const { stdout } = await nativeWindowList(true);
  const windows = nativeDialogCandidates(stdout, windowTitle, applicationPid);
  const inspected = await Promise.all(
    windows.map(async (win) => {
      const properties = await exec("xprop", [
        "-id",
        win.id,
        "_NET_WM_WINDOW_TYPE",
        "_NET_WM_STATE",
      ]).catch(() => ({ stdout: "" }));
      return /_NET_WM_WINDOW_TYPE_DIALOG|_NET_WM_STATE_MODAL/.test(properties.stdout) ||
        win.title === "Error"
        ? win.id
        : null;
    }),
  );
  return inspected.filter((id): id is string => id !== null);
}

async function nativeDialog(title: string, timeout?: number, applicationPid?: number) {
  let id = "";
  const samples: unknown[] = [];
  try {
    await expect
      .poll(
        async () => {
          const at = Date.now();
          const diagnostic = <T>(read: Promise<T>) =>
            read.catch((error: unknown) => ({ error: String(error) }));
          const diagnosticExec = (file: string, args: string[]) =>
            exec(file, args, { timeout: 1_000 });
          void Promise.all([
            diagnostic(visibleNativeDialogs(diagnosticExec, title)),
            diagnostic(diagnosticExec("wmctrl", ["-lp"])),
            diagnostic(diagnosticExec("xwininfo", ["-root", "-tree"])),
          ]).then(([x11Dialogs, ewmh, tree]) => {
            samples.push({ at, observedAt: Date.now(), x11Dialogs, ewmh, tree });
          });
          const dialogs = await nativeDialogs(title, applicationPid);
          id = dialogs.length === 1 ? dialogs[0]! : "";
          return id;
        },
        { message: `Waiting for the ${title} native dialog.`, timeout },
      )
      .not.toBe("");
    return id;
  } finally {
    await test.info().attach("native-dialog-observations", {
      body: JSON.stringify({ title, samples }),
      contentType: "application/json",
    });
  }
}

async function dismissDialog(
  title: string,
  screenshot: string,
  retry = true,
  applicationPid?: number,
) {
  const id = await nativeDialog(title, undefined, applicationPid);
  await exec("xdotool", ["windowactivate", "--sync", id]);
  if (retry) {
    // Select the observed GTK Retry button explicitly; activating a dialog does
    // not establish which of its two buttons currently owns keyboard focus.
    const { stdout } = await exec("xdotool", ["getwindowgeometry", "--shell", id]);
    const width = Number(/^WIDTH=(\d+)$/m.exec(stdout)?.[1]);
    const height = Number(/^HEIGHT=(\d+)$/m.exec(stdout)?.[1]);
    expect(width).toBeGreaterThan(0);
    expect(height).toBeGreaterThan(18);
    await exec("xdotool", [
      "mousemove",
      "--window",
      id,
      "--sync",
      String(Math.floor(width / 4)),
      String(height - 18),
    ]);
    await exec("scrot", ["--pointer", path.join(screenshotRoot, screenshot)]);
    await exec("xdotool", ["click", "1"]);
  } else {
    await exec("scrot", [path.join(screenshotRoot, screenshot)]);
    await exec("xdotool", ["key", "--clearmodifiers", "Return"]);
  }
}

async function closeApplications() {
  const errors: unknown[] = [];
  for (let pass = 0; pass < 2; pass++) {
    try {
      for (const id of await nativeDialogs()) {
        try {
          await exec("xdotool", ["windowactivate", "--sync", id]);
          await exec("xdotool", ["key", "--clearmodifiers", "Escape"]);
        } catch (error) {
          if (!(error as { stderr?: string }).stderr?.includes("BadWindow")) errors.push(error);
        }
      }
    } catch (error) {
      errors.push(error);
    }
  }
  errors.push(...(await closePendingApplications(pendingLaunches, apps, close)));
  return errors;
}

async function startFixtureServer(port = 0) {
  const server = await createServer({
    configFile: false,
    root: path.join(root, "vite"),
    server: { host: "127.0.0.1", port, strictPort: true },
    plugins: [
      {
        name: "native-fixture-receipts",
        configureServer(server) {
          server.middlewares.use((request, response, next) => {
            if (request.url === "/") {
              documentRequests += 1;
              if (failureMode === "redirect") {
                response.writeHead(302, { location: redirectTarget });
                response.end();
                return;
              }
              if (failureMode === "stall") {
                stalledDocuments += 1;
                stalledResponses.add(response);
                response.once("close", () => {
                  cancelledDocuments += 1;
                  stalledResponses.delete(response);
                });
                return;
              }
              if (failureMode !== "ready") {
                const fail = () => {
                  if (response.destroyed) return;
                  response.setHeader("content-type", "text/html");
                  response.end(
                    '<!doctype html><html><head><title>Development fixture unavailable</title></head><body><main data-rakazo-app-state="failed">Development fixture unavailable</main></body></html>',
                  );
                };
                if (
                  failureMode === "hold" &&
                  request.headers["sec-fetch-dest"] === "document" &&
                  releaseFailedDocument === undefined
                )
                  releaseFailedDocument = fail;
                else fail();
                return;
              }
            }
            if (request.url === "/rpc/health" && request.method === "POST") {
              response.setHeader("content-type", "application/json");
              response.end(JSON.stringify({ json: { ok: true, version: "0.2.2" } }));
              return;
            }
            if (request.url !== "/mounted") return next();
            mounted += 1;
            response.end("ok");
          });
        },
      },
    ],
  });
  await server.listen();
  return server;
}

test.beforeAll(async () => {
  test.setTimeout(600_000);
  root = process.env.COGINEBOT_PROTOCOL_TEST_ROOT!;
  // Set before dbus-run-session/Openbox, so OS-launched processes use the same
  // profile and associations as direct Playwright launches.
  expect(process.env.XDG_CONFIG_HOME).toBe(path.join(root, "config"));
  expect(process.env.XDG_DATA_HOME).toBe(path.join(root, "data"));
  expect(process.env.RAKAZO_PERFORMANCE_USER_DATA).toBe(path.join(root, "profiles"));
  await mkdir(root, { recursive: true });
  env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    ),
    RAKAZO_DISABLE_AUTO_UPDATE: "1",
    APPIMAGE_EXTRACT_AND_RUN: "1",
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.RAKAZO_WEB_URL;
  delete env.RAKAZO_FORCE_SETUP;
  await mkdir(screenshotRoot, { recursive: true });
  const fixture = path.join(root, "vite");
  await mkdir(fixture);
  await writeFile(
    path.join(fixture, "index.html"),
    `<!doctype html><html lang="en"><head><title>${title}</title>
    <style>:root{color-scheme:light dark}body{font-family:system-ui;color:CanvasText;background:Canvas}</style></head><body>
    <main><h1>Console fixture</h1><label>Draft <textarea aria-label="Draft"></textarea></label>
    <p data-testid="run">Synthetic Run is active</p><p id="version"></p></main>
    <script type="module">
    import { text } from './message.js';
    document.querySelector('#version').textContent = text;
    // Session-migration probes have no desktop preload and are not Console mounts.
    if (window.rakazoDesktop) fetch('/mounted', { method: 'POST' });
    if (import.meta.hot) import.meta.hot.accept('./message.js', module => {
      document.querySelector('#version').textContent = module.text;
    });
    </script></body></html>`,
  );
  await writeFile(path.join(fixture, "message.js"), 'export const text = "Initial module";');
  vite = await startFixtureServer();
  origin = vite.resolvedUrls!.local[0]!.replace(/\/$/, "");

  // This invokes the actual registration command, packaged development helper and xdg-mime.
  await exec(process.execPath, ["scripts/development.mjs", "register", "--vite-url", origin], {
    cwd: desktop,
    env,
    timeout: 300_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const launcher = JSON.parse(await readFile(path.join(desktop, "out-dev/launch.json"), "utf8"));
  devExecutable = launcher.executable;
  const artifacts = await build({
    projectDir: desktop,
    targets: Platform.LINUX.createTarget(["AppImage"]),
    publish: "never",
    config: { directories: { output: path.join(desktop, "out/protocol-ci") } },
  });
  productionExecutable = artifacts.find((file) => file.endsWith(".AppImage"))!;
  expect(productionExecutable).toBeTruthy();
});

test.afterAll(async () => {
  const errors = await closeApplications();
  const cleanup = async (operation: () => unknown) => {
    try {
      await operation();
    } catch (error) {
      errors.push(error);
    }
  };
  if (root) {
    await cleanup(closeNativeWindow);
    await cleanup(() =>
      exec(process.execPath, ["scripts/development.mjs", "unregister"], {
        cwd: desktop,
        env,
        timeout: 30_000,
      }),
    );
    for (const response of stalledResponses) await cleanup(() => response.destroy());
    await cleanup(() => vite?.close());
    for (const child of dispatches) if (child.exitCode === null) await cleanup(() => child.kill());
    await cleanup(() => rm(root, { recursive: true, force: true }));
  }
  if (errors.length) throw new AggregateError(errors, "Desktop fixture cleanup failed.");
});

test.afterEach(async () => {
  const info = test.info();
  if (info.status === info.expectedStatus) return;
  const errors: unknown[] = [];
  try {
    const nativeScreenshot = info.outputPath("native-failure.png");
    if (
      await exec("scrot", [nativeScreenshot]).then(
        () => true,
        () => false,
      )
    ) {
      await info.attach("native-failure", { path: nativeScreenshot, contentType: "image/png" });
    }
    const { stdout: windows } = await nativeWindowList(true);
    const x11Windows = await exec("xwininfo", ["-root", "-tree"], { timeout: 1_000 }).then(
      ({ stdout }) => stdout,
      (error: unknown) => ({ error: String(error) }),
    );
    const { stdout: processes } = await exec("ps", ["-eo", "pid,ppid,args"]);
    await info.attach("native-dispatch-state", {
      body: JSON.stringify(
        {
          windows,
          x11Windows,
          documents: documentRequests,
          fixtureListening: vite?.httpServer?.listening,
          applications: await Promise.all(
            [...apps].map(async (application) => ({
              pid: application.process().pid,
              exit: application.process().exitCode,
              stderr: applicationErrors.get(application),
              pages: application
                .windows()
                .map((page) => ({ url: page.url(), closed: page.isClosed() })),
              main: await Promise.race([
                application
                  .evaluate(({ app, BrowserWindow }) => ({
                    ready: app.isReady(),
                    windows: BrowserWindow.getAllWindows().map((win) => ({
                      id: win.id,
                      bounds: win.getBounds(),
                      visible: win.isVisible(),
                      url: win.webContents.getURL(),
                      loading: win.webContents.isLoading(),
                    })),
                    marks: performance
                      .getEntriesByType("mark")
                      .map(({ name, startTime }) => ({ name, startTime })),
                  }))
                  .catch((error: Error) => ({ error: error.message })),
                // A synchronous native error box can block main-process RPC.
                delay(1_000, { error: "Main-process diagnostics timed out." }),
              ]),
            })),
          ),
          processes: processes
            .split("\n")
            .filter((line) => /coginebot|AppImage|xdg-open/.test(line)),
          children: dispatches.map((child) => ({
            pid: child.pid,
            exit: child.exitCode,
            signal: child.signalCode,
          })),
        },
        null,
        2,
      ),
      contentType: "application/json",
    });
  } catch (error) {
    errors.push(error);
  }
  errors.push(...(await closeApplications()));
  if (errors.length) throw new AggregateError(errors, "Desktop failure cleanup failed.");
});

test("a system link restores first-run setup without bypassing it", async () => {
  const production = await electron.launch({
    executablePath: productionExecutable,
    env: { ...env, RAKAZO_WEB_URL: "", RAKAZO_FORCE_SETUP: "1" },
    args: ["--no-sandbox"],
  });
  apps.add(production);
  const setup = await production.firstWindow();
  await expect(setup.getByRole("heading", { name: "Welcome to CogineBot" })).toBeVisible();
  await production.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.hide());
  const delivered = dispatch("coginebot://bot/");
  await expect
    .poll(() =>
      production.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isVisible()),
    )
    .toBe(true);
  await delivered();
  await expect(setup.getByRole("heading", { name: "Welcome to CogineBot" })).toBeVisible();
  expect(mounted).toBe(0);
  await setup.screenshot({ path: path.join(screenshotRoot, "deep-links-setup-restored.png") });
  await setup.getByRole("radio", { name: /Existing instance/ }).check();
  await setup.locator("#server-url").fill(origin);
  await setup.getByRole("button", { name: "Continue" }).click();
  const connected = await consoleWindow(production);
  await expect(connected.getByRole("heading", { name: "Console fixture" })).toBeVisible();
  const setupFile = path.join(env.RAKAZO_PERFORMANCE_USER_DATA!, "setup.json");
  await expect
    .poll(async () => {
      const contents = await readFile(setupFile, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      return contents === null ? null : JSON.parse(contents);
    })
    .toMatchObject({ mode: "existing", serverUrl: origin });
  await close(production);
});

test("local T3 approval opens a sandboxed popup and reaches the app callback", async () => {
  const production = await launch(productionExecutable);
  const page = await consoleWindow(production);
  const provider = new URL("/t3-fixture/authorize", origin);
  provider.hostname = "localhost";
  const callback = `${origin}/mcp/oauth/callback?code=fixture-code&state=fixture-state`;
  await page.context().route(provider.href, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<a href="${callback.replaceAll("&", "&amp;")}">Approve</a>`,
    }),
  );
  await page.context().route(callback, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<script>
        new BroadcastChannel("rakazo-mcp-oauth").postMessage({ type: "mcp-oauth-complete" });
      </script>`,
    }),
  );
  await page.evaluate(
    ({ name, authorize }) => {
      const button = document.createElement("button");
      button.textContent = "Connect T3 Code";
      document.querySelector("main")!.append(button);
      const channel = new BroadcastChannel("rakazo-mcp-oauth");
      channel.onmessage = (event) => {
        if (event.data.type === "mcp-oauth-complete") button.textContent = "T3 Code connected";
      };
      button.onclick = () => {
        const popup = window.open("about:blank", name, "popup,width=560,height=720");
        if (!popup) return;
        popup.opener = null;
        popup.location.href = authorize;
      };
    },
    { name: LOCAL_T3_OAUTH_POPUP_NAME, authorize: provider.href },
  );
  const [popup] = await Promise.all([
    production.waitForEvent("window"),
    page.getByRole("button", { name: "Connect T3 Code" }).click(),
  ]);
  const approve = popup.getByRole("link", { name: "Approve" });
  await expect(approve).toBeVisible();
  expect(
    await popup.evaluate(() => ({ opener: window.opener, bridge: "rakazoDesktop" in window })),
  ).toEqual({ opener: null, bridge: false });
  await approve.click();
  await expect(page.getByRole("button", { name: "T3 Code connected" })).toBeVisible();
  await page.screenshot({ path: path.join(screenshotRoot, "deep-links-local-t3-connected.png") });
  await close(production);
});

test("installed AppImage and development launcher coexist and OS links restore without reloading", async () => {
  const initialMounts = mounted;
  const production = await launch(productionExecutable);
  const productionWindow = await consoleWindow(production);
  const development = await launch(devExecutable);
  const window = await consoleWindow(development);
  await productionWindow.getByLabel("Draft").fill("Installed draft");
  await window.getByLabel("Draft").fill("Development draft");
  const identity = (app: ElectronApplication) =>
    app.evaluate(({ app, BrowserWindow }) => ({
      packaged: app.isPackaged,
      name: app.getName(),
      profile: app.getPath("userData"),
      session: app.getPath("sessionData"),
      window: BrowserWindow.getAllWindows()[0]!.id,
    }));
  const installedIdentity = await identity(production);
  const developmentIdentity = await identity(development);
  developmentProfile = developmentIdentity.profile;
  await writeFile(path.join(developmentProfile, "preserved-data.txt"), "Keep development data");
  expect(installedIdentity.packaged && developmentIdentity.packaged).toBe(true);
  expect(developmentIdentity.name).toBe("CogineBot Dev");
  expect(developmentIdentity.profile).not.toBe(installedIdentity.profile);
  expect(developmentIdentity.session).not.toBe(installedIdentity.session);
  await productionWindow.evaluate(() => localStorage.setItem("isolation", "installed"));
  expect(await window.evaluate(() => localStorage.getItem("isolation"))).toBeNull();
  const setCookie = (app: ElectronApplication, value: string) =>
    app.evaluate(async ({ BrowserWindow }, value) => {
      const contents = BrowserWindow.getAllWindows()[0]!.webContents;
      await contents.session.cookies.set({
        url: contents.getURL(),
        name: "session-fixture",
        value,
      });
    }, value);
  await setCookie(production, "installed");
  expect(
    await development.evaluate(async ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]!.webContents.session.cookies.get({
        name: "session-fixture",
      }),
    ),
  ).toEqual([]);
  // The heading can be visible before the fixture's asynchronous mount POST arrives.
  await expect.poll(() => mounted).toBe(initialMounts + 2);
  for (const action of ["minimize", "hide"] as const) {
    await development.evaluate(({ BrowserWindow }, action) => {
      BrowserWindow.getAllWindows()[0]![action]();
    }, action);
    await expect
      .poll(() =>
        development.evaluate(({ BrowserWindow }, action) => {
          const win = BrowserWindow.getAllWindows()[0]!;
          return action === "minimize" ? win.isMinimized() : !win.isVisible();
        }, action),
      )
      .toBe(true);
    const delivered = dispatch("coginebot-dev://bot/");
    await expect
      .poll(() =>
        development.evaluate(({ BrowserWindow }) => {
          const win = BrowserWindow.getAllWindows()[0]!;
          return win.isVisible() && !win.isMinimized();
        }),
      )
      .toBe(true);
    await delivered();
    await expect(window.getByLabel("Draft")).toHaveValue("Development draft");
    await expect(window.getByTestId("run")).toHaveText("Synthetic Run is active");
  }
  const repeats = Array.from({ length: 4 }, () => dispatch("coginebot://bot/"));
  await Promise.all(repeats.map((complete) => complete()));
  await expect(productionWindow.getByLabel("Draft")).toHaveValue("Installed draft");
  expect(await identity(production)).toEqual(installedIdentity);
  expect(await identity(development)).toEqual(developmentIdentity);
  expect(mounted).toBe(initialMounts + 2);

  await writeFile(path.join(root, "vite/message.js"), 'export const text = "Updated by Vite HMR";');
  await expect(window.locator("#version")).toHaveText("Updated by Vite HMR");
  await expect(window.getByLabel("Draft")).toHaveValue("Development draft");
  await window.screenshot({
    path: path.join(screenshotRoot, "deep-links-development-restored.png"),
  });
  const delivered = dispatch("coginebot-dev://bot/?target=https://example.test");
  // Linux showErrorBox displays its supplied title in the body; its WM title is Error.
  await dismissDialog("Error", "deep-links-invalid-entry.png", false);
  await delivered();
  await expect(window.getByLabel("Draft")).toHaveValue("Development draft");
  expect(window.url()).toBe(`${origin}/`);
  await productionWindow.screenshot({
    path: path.join(screenshotRoot, "deep-links-installed-restored.png"),
  });
  const handler = await exec("xdg-mime", ["query", "default", "x-scheme-handler/coginebot"], {
    env,
  });
  expect(handler.stdout.trim()).toBe("coginebot.desktop");
  const entry = await readFile(
    path.join(env.XDG_DATA_HOME!, "applications/coginebot.desktop"),
    "utf8",
  );
  expect(entry).toContain(productionExecutable);
  await close(development);
  await close(production);
});

test("registered OS dispatch cold-starts each distribution once, including repeated requests", async () => {
  for (const scheme of ["coginebot", "coginebot-dev"]) {
    const before = mounted;
    const requestsBefore = documentRequests;
    const delivered = dispatch(`${scheme}://bot/`);
    // The first document request establishes that the cold process owns its lock.
    await expect.poll(() => documentRequests).toBeGreaterThan(requestsBefore);
    const repeats = Array.from({ length: 3 }, () => dispatch(`${scheme}://bot/`));
    await Promise.all(repeats.map((complete) => complete()));
    await expect.poll(async () => (await nativeWindows()).length).toBe(1);
    await expect.poll(() => mounted).toBe(before + 1);
    await exec("scrot", [path.join(screenshotRoot, `deep-links-${scheme}-cold.png`)]);
    await closeNativeWindow();
    await delivered();
  }
});

test("a rebound workspace owns only its development association", async () => {
  test.setTimeout(300_000);
  const workspace = path.join(root, "second-workspace");
  await mkdir(workspace);
  const original = await launch(devExecutable);
  const originalWindow = await consoleWindow(original);
  await originalWindow.getByLabel("Draft").fill("Keep the first workspace draft");
  let reboundRequests = 0;
  const reboundVite = await createServer({
    configFile: false,
    root: path.join(root, "vite"),
    server: { host: "127.0.0.1", port: 0 },
    plugins: [
      {
        name: "rebound-workspace-receipt",
        configureServer(server) {
          server.middlewares.use((request, _response, next) => {
            if (request.url === "/") reboundRequests += 1;
            next();
          });
        },
      },
    ],
  });
  await reboundVite.listen();
  const reboundOrigin = reboundVite.resolvedUrls!.local[0]!.replace(/\/$/, "");
  const output = path.join(desktop, "out-dev/rebound");
  await mkdir(output, { recursive: true });
  const configFile = path.join(output, "build-config.json");
  const { build: base } = JSON.parse(await readFile(path.join(desktop, "package.json"), "utf8"));
  await writeFile(
    configFile,
    JSON.stringify({
      ...developmentBuildConfiguration(
        { workspaceRoot: workspace, viteUrl: reboundOrigin },
        output,
        base,
      ),
      afterPack: path.join(desktop, "scripts/development-after-pack.mjs"),
    }),
  );
  await build({
    projectDir: desktop,
    targets: Platform.LINUX.createTarget(["dir"]),
    publish: "never",
    config: configFile,
  });
  const { executable } = JSON.parse(
    await readFile(path.join(output, "build-receipt.json"), "utf8"),
  );
  await exec(executable, ["--no-sandbox", "--coginebot-register-protocol"], { env });
  const entry = path.join(env.XDG_DATA_HOME!, "applications/coginebot-dev.desktop");
  const rebound = await readFile(entry, "utf8");
  expect(rebound).toContain(executable);
  const delivered = dispatch("coginebot-dev://bot/");
  await expect.poll(async () => (await nativeWindows()).length).toBe(2);
  await expect.poll(() => reboundRequests).toBeGreaterThan(0);
  await expect(originalWindow.getByLabel("Draft")).toHaveValue("Keep the first workspace draft");
  expect(originalWindow.url()).toBe(`${origin}/`);
  expect(await readFile(entry, "utf8")).toBe(rebound);
  await close(original);
  await exec(process.execPath, ["scripts/development.mjs", "unregister"], { cwd: desktop, env });
  expect(await readFile(entry, "utf8")).toBe(rebound);
  await expect.poll(async () => (await nativeWindows()).length).toBe(1);
  await closeNativeWindow();
  await delivered();
  await exec(executable, ["--no-sandbox", "--coginebot-unregister-protocol"], { env });
  await reboundVite.close();
  await expect(readFile(entry)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(path.join(developmentProfile, "preserved-data.txt"), "utf8")).toBe(
    "Keep development data",
  );
  expect(
    (
      await exec("xdg-mime", ["query", "default", "x-scheme-handler/coginebot"], { env })
    ).stdout.trim(),
  ).toBe("coginebot.desktop");
  await exec(devExecutable, ["--no-sandbox", "--coginebot-register-protocol"], { env });
});

test("an unavailable Vite server offers native Retry and recovers without production setup", async () => {
  await vite.close();
  // A failed first navigation may delay Playwright initialization until Retry.
  const starting = launch(devExecutable);
  void starting.catch(() => undefined);
  const dialog = await nativeDialog("CogineBot Dev");
  await expect
    .poll(
      async () => (await nativeWindows("CogineBot Dev")).filter((win) => win.id !== dialog).length,
    )
    .toBe(1);
  // Restore the same address before accepting the native dialog's Retry button.
  vite = await startFixtureServer(Number(new URL(origin).port));
  await dismissDialog("CogineBot Dev", "deep-links-development-unavailable.png");
  const development = await starting;
  const window = await consoleWindow(development);
  expect(
    await development.evaluate(
      ({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().filter((win) => win.getBounds().width > 1).length,
    ),
  ).toBe(1);
  await expect(window.getByRole("heading", { name: "Welcome to CogineBot" })).toHaveCount(0);
  await expect(window.locator("#version")).toHaveText("Updated by Vite HMR");
  await window.screenshot({
    path: path.join(screenshotRoot, "deep-links-development-retried.png"),
  });
  await close(development);
});

test("closing the old failed window during Retry keeps recovery alive", async () => {
  failureMode = "failed";
  const development = await launch(devExecutable);
  const applicationPid = development.process().pid;
  expect(applicationPid).toBeGreaterThan(0);
  await nativeDialog("CogineBot Dev", undefined, applicationPid);
  const previous = await development.evaluate(
    ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find((win) => win.getBounds().width > 1)!.id,
  );
  failureMode = "hold";
  await dismissDialog(
    "CogineBot Dev",
    "deep-links-development-first-failure.png",
    true,
    applicationPid,
  );
  await expect.poll(() => releaseFailedDocument !== undefined).toBe(true);
  await development.evaluate(
    ({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.close(),
    previous,
  );
  releaseFailedDocument!();
  await nativeDialog("CogineBot Dev", undefined, applicationPid);
  expect(
    await development.evaluate(
      ({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().filter((win) => win.getBounds().width > 1).length,
    ),
  ).toBe(1);
  failureMode = "ready";
  await dismissDialog(
    "CogineBot Dev",
    "deep-links-development-retry-after-close.png",
    true,
    applicationPid,
  );
  await consoleWindow(development);
  await close(development);
});

test("development startup rejects another origin but permits a same-origin redirect", async () => {
  let unexpectedRequests = 0;
  const unexpected = createHttpServer((_request, response) => {
    unexpectedRequests += 1;
    response.end("<main>Unexpected origin</main>");
  });
  await new Promise<void>((resolve) => unexpected.listen(0, "127.0.0.1", resolve));
  const address = unexpected.address();
  if (address === null || typeof address === "string") throw new Error("Missing redirect port.");
  try {
    // Legacy production markers must not send a Dev profile through a hidden probe.
    await mkdir(path.join(developmentProfile, "Local Storage"), { recursive: true });
    failureMode = "redirect";
    redirectTarget = `http://127.0.0.1:${address.port}/`;
    // A blocked first navigation can delay Playwright initialization until Retry.
    const starting = launch(devExecutable);
    void starting.catch(() => undefined);
    await nativeDialog("CogineBot Dev");
    expect(unexpectedRequests).toBe(0);
    redirectTarget = "/console";
    await dismissDialog("CogineBot Dev", "deep-links-development-redirect.png");
    const development = await starting;
    const window = await consoleWindow(development);
    expect(window.url()).toBe(`${origin}/console`);
    expect(unexpectedRequests).toBe(0);
    redirectTarget = `http://127.0.0.1:${address.port}/`;
    await window.goto(`${origin}/`).catch(() => undefined);
    await expect(window.getByRole("heading", { name: "Console fixture" })).toBeVisible();
    expect(window.url()).toBe(`${origin}/console`);
    expect(unexpectedRequests).toBe(0);
    await close(development);
  } finally {
    failureMode = "ready";
    await new Promise<void>((resolve, reject) =>
      unexpected.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("a development server that never responds is cancelled before native Retry", async () => {
  const before = { started: stalledDocuments, cancelled: cancelledDocuments };
  failureMode = "stall";
  try {
    const starting = launch(devExecutable);
    void starting.catch(() => undefined);
    await expect.poll(() => stalledDocuments).toBe(before.started + 1);
    // Allow the existing eight-second load budget plus native UI scheduling.
    await nativeDialog("CogineBot Dev", 15_000);
    await expect.poll(() => cancelledDocuments).toBe(before.cancelled + 1);
    failureMode = "ready";
    await dismissDialog("CogineBot Dev", "deep-links-development-stalled.png");
    const development = await starting;
    await consoleWindow(development);
    expect(stalledDocuments).toBe(before.started + 1);
    await close(development);
  } finally {
    failureMode = "ready";
    for (const response of stalledResponses) response.destroy();
  }
});

test("failed native recovery teardown closes a launcher before attachment settles", async () => {
  await vite.close();
  const starting = launch(devExecutable);
  void starting.catch(() => undefined);
  try {
    const dialogId = await nativeDialog("CogineBot Dev");
    const launcherWindows = async () =>
      (await nativeWindows("CogineBot Dev")).filter((window) => window.id !== dialogId);
    let failedWindow: { id: string; pid: number } | undefined;
    await expect
      .poll(async () => {
        const candidates = await launcherWindows();
        if (candidates.length === 1) failedWindow = candidates[0];
        return candidates.length;
      })
      .toBe(1);
    expect(failedWindow).toBeDefined();
    expect(await closeApplications()).toEqual([]);
    await expect
      .poll(() => {
        try {
          process.kill(failedWindow!.pid, 0);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
          throw error;
        }
      })
      .toBe(false);
    expect(pendingLaunches.size).toBe(0);
    expect(apps.size).toBe(0);
  } finally {
    vite = await startFixtureServer(Number(new URL(origin).port));
  }
});
