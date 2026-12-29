import type {
  AdapterContext,
  AgentToolExecutionResult,
  BrowserActKind,
  BrowserActRequest,
  BrowserActStep,
  BrowserProvider,
  ComputerRef,
} from "@rakazo/adapter-kit";
import { ComputerResourceError, MAX_BROWSER_UPLOAD_FILES } from "@rakazo/adapter-kit";
import { LoginFieldLabel } from "@rakazo/contracts";
import type { LoginCredentialRevision, LoginField } from "./bot-secrets.js";
import {
  CONNECTOR_REDACTION_MAX_DEPTH,
  CONNECTOR_REDACTION_MAX_NODES,
  redactConnectorPayload,
} from "./connector-safety.js";
import { isLoopbackAddress } from "./network-address.js";
import { TOOL_RESULT_TEXT_LIMIT } from "./pi-runtime-limits.js";
import { withAbort } from "./web-ssrf.js";

const MAX_BROWSER_ACTIONS = 24;
export const BROWSER_ACT_KINDS = ["click", "fill", "type", "upload", "fill_secret"] as const;
const BROWSER_CONTROL_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "option",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "switch",
  "slider",
  "spinbutton",
  "treeitem",
  "file upload",
  "generic",
]);
const BROWSER_CONTROL_TAGS = new Set([
  "input",
  "textarea",
  "select",
  "button",
  "a",
  "div",
  "span",
  "label",
  "summary",
  "details",
]);

class BrowserToolInputError extends Error {}

function refusedInput(error: string) {
  return { ok: false, completed: 0, uncertain: false, error };
}

/** Fills a saved website login by name; the model never supplies or sees the value. */
export type SecretFillStep = {
  kind: "fill_secret";
  ref: string;
  secret: string;
  field: string;
};
export type BrowserActInput = BrowserActStep | SecretFillStep;
export type ResolveSecretFill = (step: SecretFillStep) => Promise<
  | {
      text: string;
      origin: string;
      field: LoginField;
      credential: LoginCredentialRevision;
    }
  | { error: string }
>;

const DOCKER_LOOPBACK_NAVIGATION_NOTE =
  "Could not reach this local address from the desktop browser. Servers started in `/workspace` `shell` exit when the command finishes and run in an isolated offline container that `browser_navigate` cannot reach. Verify local `/workspace` web servers inside a single `shell` command (start server, run tests/curl/headless checks, stop server), or use `save_page` for interactive UIs. Do not switch to `computer_act` for this error page.";

function isLoopbackOrContainerHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "0.0.0.0" ||
    host === "[::]" ||
    host === "::" ||
    host === "host.docker.internal"
  ) {
    return true;
  }
  return isLoopbackAddress(host);
}

const LOOPBACK_CONNECTION_ERROR_PATTERN =
  /ERR_CONNECTION_REFUSED|ERR_NAME_NOT_RESOLVED|ERR_ADDRESS_UNREACHABLE|ERR_ADDRESS_INVALID|ERR_EMPTY_RESPONSE|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_CONNECTION_TIMED_OUT|ERR_CONNECTION_FAILED|ECONNREFUSED|ENOTFOUND|chrome-error:\/\//i;

function isLoopbackNavigationFailure(result: { url?: string; error?: string }): boolean {
  if (typeof result.error === "string" && result.error.trim().length > 0) {
    return LOOPBACK_CONNECTION_ERROR_PATTERN.test(result.error);
  }
  return typeof result.url === "string" && result.url.startsWith("chrome-error://");
}

function looksLikeLocalFilePath(raw: string): boolean {
  return (
    /^file:/i.test(raw) ||
    raw.startsWith("/") ||
    raw.startsWith("./") ||
    raw.startsWith("../") ||
    /^[a-zA-Z]:[\\/]/.test(raw)
  );
}

const LOCAL_FILE_NAVIGATE_ERROR =
  "An HTTP(S) URL without embedded credentials is required. Local files cannot be opened directly in browser_navigate; use save_page to publish HTML, attach_file to share a file, or inspect/verify local HTML inside a single shell command.";

export async function browserNavigateFromTool(
  browser: BrowserProvider,
  computer: ComputerRef,
  context: AdapterContext,
  args: Record<string, unknown>,
) {
  const url = String(args.url ?? "").trim();
  if (looksLikeLocalFilePath(url)) return refusedInput(LOCAL_FILE_NAVIGATE_ERROR);
  if (!URL.canParse(url))
    return refusedInput("An HTTP(S) URL without embedded credentials is required");
  let isDockerLoopback = false;
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) {
      return {
        error: "An HTTP(S) URL without embedded credentials is required",
        uncertain: false,
      };
    }
    isDockerLoopback = computer.kind === "docker" && isLoopbackOrContainerHost(parsed.hostname);
    const result = await browser.navigate(computer, { url, signal: context.signal }, context);
    if (isDockerLoopback && isLoopbackNavigationFailure(result)) {
      return {
        ok: false,
        ...(typeof result.url === "string" ? { url: result.url.slice(0, 256) } : {}),
        error: result.error?.trim() || "Local address unreachable from the desktop browser",
        note: DOCKER_LOOPBACK_NAVIGATION_NOTE,
      };
    }
    return formatBrowserResult(result);
  } catch (error) {
    context.signal.throwIfAborted();
    if (error instanceof ComputerResourceError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (isDockerLoopback && isLoopbackNavigationFailure({ error: message })) {
      return {
        ok: false,
        error: message,
        note: DOCKER_LOOPBACK_NAVIGATION_NOTE,
      };
    }
    return {
      error: message,
      fallback: "computer_act" as const,
    };
  }
}

export async function browserSnapshotFromTool(
  browser: BrowserProvider,
  computer: ComputerRef,
  context: AdapterContext,
  args: Record<string, unknown>,
) {
  void args;
  try {
    const result = await browser.snapshot(computer, { signal: context.signal }, context);
    return formatBrowserResult(result);
  } catch (error) {
    context.signal.throwIfAborted();
    if (error instanceof ComputerResourceError) throw error;
    return {
      error: error instanceof Error ? error.message : String(error),
      fallback: "computer_act" as const,
    };
  }
}

export const LOGIN_FIELDS_FILLED_NOTE = "Login fields filled. No form-submit action was sent.";
const LOGIN_FILL_UNKNOWN_NOTE =
  "The login fill outcome is uncertain. Check the page before trying again.";

export async function browserActFromTool(
  browser: BrowserProvider,
  computer: ComputerRef,
  context: AdapterContext,
  args: Record<string, unknown>,
  options: {
    resolveSecretFill?: ResolveSecretFill;
    recheckSecretFill?: (
      credentials: readonly LoginCredentialRevision[],
    ) => Promise<{ error: string; code?: string } | undefined>;
    redactions?: () => string[];
    onLoginFillOutcome?: (status: string) => void;
    resolveUploadPath?: (path: string) => string;
    uploadRoots?: string[];
  } = {},
) {
  const actionContext = {
    ...context,
  };
  const preparationSignal = AbortSignal.any([context.signal, AbortSignal.timeout(22_000)]);
  let dispatchStarted = false;
  try {
    preparationSignal.throwIfAborted();
    const actions: BrowserActStep[] = [];
    const loginCredentials: LoginCredentialRevision[] = [];
    const request: BrowserActRequest = { actions, signal: context.signal };
    const steps = parseBrowserActions(args.actions);
    if (
      steps.some(
        (step) => step.kind === "fill_secret" || step.kind === "type" || step.kind === "upload",
      )
    ) {
      let supported = false;
      try {
        supported = await withAbort(
          Promise.resolve().then(
            () =>
              browser.supportsPageActions?.(computer, actionContext, request, preparationSignal) ??
              false,
          ),
          preparationSignal,
        );
      } catch {
        preparationSignal.throwIfAborted();
      }
      preparationSignal.throwIfAborted();
      if (!supported) return refusedInput("Page browser action is unavailable on this computer.");
    }
    // Resolve every saved login before acting, so a missing one cannot leave a half-filled form.
    for (const step of steps) {
      preparationSignal.throwIfAborted();
      if (step.kind === "upload") {
        if (!options.resolveUploadPath || !options.uploadRoots?.length)
          throw new BrowserToolInputError("File uploads are unavailable for this workspace.");
        let paths: string[];
        try {
          paths = step.paths.map(options.resolveUploadPath);
        } catch (error) {
          throw new BrowserToolInputError(error instanceof Error ? error.message : String(error));
        }
        actions.push({ ...step, paths, roots: [...options.uploadRoots] });
        continue;
      }
      if (step.kind !== "fill_secret") {
        actions.push(step);
        continue;
      }
      let resolved: Awaited<ReturnType<ResolveSecretFill>>;
      try {
        resolved = options.resolveSecretFill
          ? await withAbort(
              Promise.resolve().then(() => options.resolveSecretFill!(step)),
              preparationSignal,
            )
          : { error: "Saved logins are unavailable here." };
      } catch {
        preparationSignal.throwIfAborted();
        return refusedInput("This saved login could not be loaded.");
      }
      preparationSignal.throwIfAborted();
      if ("error" in resolved) return refusedInput(resolved.error);
      loginCredentials.push(resolved.credential);
      actions.push({
        kind: "fill",
        ref: step.ref,
        text: resolved.text,
        origin: resolved.origin,
        field: resolved.field,
      });
    }
    if (loginCredentials.length > 0 && options.recheckSecretFill) {
      try {
        const refusal = await withAbort(
          options.recheckSecretFill(loginCredentials),
          preparationSignal,
        );
        if (refusal) return { ...refusedInput(refusal.error), ...refusal };
      } catch {
        preparationSignal.throwIfAborted();
        return refusedInput("This saved login could not be verified.");
      }
    }
    preparationSignal.throwIfAborted();
    // Preparation stays bounded, but must not consume the helper's action budget.
    actionContext.signal = AbortSignal.any([context.signal, AbortSignal.timeout(22_000)]);
    dispatchStarted = true;
    const result = await withAbort(
      Promise.resolve().then(() => browser.act(computer, request, actionContext)),
      actionContext.signal,
    );
    const attemptedFills = steps
      .slice(0, result.completed ?? 0)
      .filter((step) => step.kind === "fill_secret").length;
    const verified = result.loginFieldsFilled;
    const filled =
      typeof verified === "number" &&
      Number.isInteger(verified) &&
      verified >= 0 &&
      verified <= attemptedFills
        ? verified
        : undefined;
    const { loginFieldsFilled: _providerCount, ...browserResult } = result;
    let outcome = browserResult;
    if (loginCredentials.length > 0) {
      const refusedBeforeDispatch =
        result.ok === false && result.completed === 0 && result.uncertain === false;
      const status = refusedBeforeDispatch
        ? "No login fields were filled."
        : result.uncertain || filled === undefined
          ? LOGIN_FILL_UNKNOWN_NOTE
          : filled === 0
            ? "No login fields were filled."
            : filled < loginCredentials.length
              ? "Some login fields were filled. Check the page before continuing."
              : filled === steps.length && result.ok
                ? LOGIN_FIELDS_FILLED_NOTE
                : "Login fields filled.";
      outcome = {
        ...browserResult,
        ...(filled !== undefined && { loginFieldsFilled: filled }),
        ...((status === LOGIN_FIELDS_FILLED_NOTE || status === LOGIN_FILL_UNKNOWN_NOTE) && {
          note: status,
        }),
      };
      options.onLoginFillOutcome?.(status);
    }
    return redactBrowserResult(formatBrowserResult(outcome), options.redactions?.() ?? []);
  } catch (error) {
    context.signal.throwIfAborted();
    if (error instanceof ComputerResourceError) {
      if (dispatchStarted) {
        options.onLoginFillOutcome?.(LOGIN_FILL_UNKNOWN_NOTE);
        throw new ComputerResourceError(
          error.kind,
          `${error.message} The browser action may have already run; inspect the page after recovery before repeating it.`,
          { health: error.health, cause: error, uncertain: true },
        );
      }
      throw error;
    }
    if (preparationSignal.aborted && !dispatchStarted) {
      return { ...refusedInput("Page browser action timed out before dispatch."), timedOut: true };
    }
    if (error instanceof BrowserToolInputError) return refusedInput(error.message);
    if (dispatchStarted) options.onLoginFillOutcome?.(LOGIN_FILL_UNKNOWN_NOTE);
    return redactBrowserResult(
      {
        ok: false,
        uncertain: true,
        error: error instanceof Error ? error.message : String(error),
        fallback: "computer_act" as const,
      },
      options.redactions?.() ?? [],
    );
  }
}

export function parseBrowserActions(value: unknown): BrowserActInput[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new BrowserToolInputError("browser_act requires at least one action");
  }
  if (value.length > MAX_BROWSER_ACTIONS) {
    throw new BrowserToolInputError(`browser_act accepts at most ${MAX_BROWSER_ACTIONS} actions`);
  }
  return value.map((raw, index) => {
    if (!raw || typeof raw !== "object") {
      throw new BrowserToolInputError(`browser_act action ${index} must be an object`);
    }
    const action = raw as Record<string, unknown>;
    const kind = String(action.kind ?? "") as BrowserActKind | "fill_secret";
    if (!(BROWSER_ACT_KINDS as readonly string[]).includes(kind)) {
      throw new BrowserToolInputError(`browser_act action ${index} has unsupported kind`);
    }
    const ref = String(action.ref ?? "").trim();
    if (!ref) throw new BrowserToolInputError(`browser_act action ${index} requires ref`);
    if (kind === "upload") {
      if (
        !Array.isArray(action.paths) ||
        action.paths.length === 0 ||
        action.paths.length > MAX_BROWSER_UPLOAD_FILES ||
        action.paths.some((path) => typeof path !== "string" || !path.trim())
      )
        throw new BrowserToolInputError(
          `browser_act upload requires 1 to ${MAX_BROWSER_UPLOAD_FILES} file paths`,
        );
      return { kind, ref, paths: action.paths.map((path) => String(path)) };
    }
    if (kind === "fill_secret") {
      const secret = String(action.secret ?? "").trim();
      const field = LoginFieldLabel.safeParse(action.field);
      if (!secret) throw new BrowserToolInputError("browser_act fill_secret requires secret");
      if (!field.success) {
        throw new BrowserToolInputError("browser_act fill_secret requires a login field label");
      }
      return { kind, ref, secret, field: field.data };
    }
    if (kind === "fill" || kind === "type") {
      if (typeof action.text !== "string") {
        throw new BrowserToolInputError(`browser_act ${kind} requires text`);
      }
      return { kind, ref, text: String(action.text) };
    }
    return { kind, ref };
  });
}

/** Snapshot strings can quote a secret differently from its raw stored representation. */
export function redactBrowserResult<T>(result: T, secrets: string[]): unknown {
  if (result === undefined) return result;
  try {
    const value = JSON.parse(JSON.stringify(result));
    const refs = new Set<string>(
      Array.isArray(value?.elements)
        ? value.elements.flatMap((element: { ref?: unknown }) =>
            typeof element?.ref === "string" && element.ref.length > 0 ? [element.ref] : [],
          )
        : [],
    );
    const optionRefs = new Set<string>(
      Array.isArray(value?.elements)
        ? value.elements.flatMap(
            (element: { options?: Array<{ value?: unknown; valueRef?: unknown }> }) =>
              (element.options ?? []).flatMap((option) =>
                option.valueRef === true &&
                typeof option.value === "string" &&
                /^or2\.[0-9a-f]{32}$/.test(option.value)
                  ? [option.value]
                  : [],
              ),
          )
        : [],
    );
    const tokens = new Set([...refs, ...optionRefs]);
    const pattern = tokens.size
      ? new RegExp(
          `(${[...tokens].map((ref) => ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`,
          "g",
        )
      : undefined;
    let nodes = 0;
    const visit = (item: unknown, key = "", depth = 0): unknown => {
      if (++nodes > CONNECTOR_REDACTION_MAX_NODES || depth > CONNECTOR_REDACTION_MAX_DEPTH)
        throw new Error("redaction_error");
      if (typeof item === "string") {
        if (
          (key === "ref" && refs.has(item)) ||
          (key === "value" && optionRefs.has(item)) ||
          (key === "role" && BROWSER_CONTROL_ROLES.has(item)) ||
          (key === "tag" && BROWSER_CONTROL_TAGS.has(item)) ||
          (key === "fallback" && item === "computer_act")
        )
          return item;
        if (key === "tree" && pattern)
          return item
            .split(pattern)
            .map((part) => (tokens.has(part) ? part : redactConnectorPayload(part, secrets)))
            .join("");
        return redactConnectorPayload(item, secrets);
      }
      if (Array.isArray(item)) return item.map((child) => visit(child, key, depth + 1));
      if (item && typeof item === "object")
        return Object.fromEntries(
          Object.entries(item).map(([name, child]) => [name, visit(child, name, depth + 1)]),
        );
      return item;
    };
    return visit(value);
  } catch {
    return { error: "redaction_error" };
  }
}

/** Keep the bounded page tree in model text and full structured controls in details. */
export function browserResultForModel<T>(result: T): T | AgentToolExecutionResult {
  if (!result || typeof result !== "object") return result;
  const { elements, ...view } = result as { elements?: unknown; tree?: unknown } & Record<
    string,
    unknown
  >;
  if (!Array.isArray(elements) || typeof view.tree !== "string") return result;
  let text = JSON.stringify(view);
  if (text.length > TOOL_RESULT_TEXT_LIMIT) {
    const tree = view.tree;
    const starts = elements.map((element: { role?: string; name?: string; ref?: string }) => {
      const line = `- ${element.role} ${JSON.stringify(element.name ?? "")} [${element.ref}]`;
      return tree.startsWith(line) ? 0 : tree.lastIndexOf(`\n${line}`);
    });
    const start = starts.length ? Math.min(...starts) : tree.length;
    const suffix = start >= 0 ? tree.slice(start) : "";
    const prefix = Array.from(tree.slice(0, Math.max(0, start)));
    const encode = (length: number) =>
      JSON.stringify({
        ...view,
        tree: `${prefix.slice(0, length).join("")}\n[page text truncated]\n${suffix}`,
      });
    if (start >= 0 && encode(0).length <= TOOL_RESULT_TEXT_LIMIT) {
      let low = 0,
        high = prefix.length;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (encode(middle).length <= TOOL_RESULT_TEXT_LIMIT) low = middle;
        else high = middle - 1;
      }
      text = encode(low);
    } else {
      const outcome = Object.fromEntries(
        [
          "ok",
          "completed",
          "uncertain",
          "timedOut",
          "loading",
          "navigationOutcomeKnown",
          "loginFieldsFilled",
          "fallback",
        ]
          .filter(
            (key) =>
              typeof view[key] === "boolean" ||
              typeof view[key] === "number" ||
              (key === "fallback" && view[key] === "computer_act"),
          )
          .map((key) => [key, view[key]]),
      );
      text = JSON.stringify({
        ...outcome,
        snapshotOmitted: true,
        note: "Page snapshot omitted because its metadata and controls exceed the model text budget. Inspect the current state before continuing. Do not replay completed or uncertain actions.",
      });
    }
  }
  return { kind: "agent_tool_result", content: [{ type: "text", text }], details: result };
}

function hasAsciiControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

export function browserScreenshotPath(
  rawPath: unknown,
  options?: {
    mimeType?: "image/png" | "image/jpeg";
    now?: number;
    teamBotOnly?: boolean;
  },
): { path: string } | { error: string } {
  const mimeType = options?.mimeType;
  const defaultExt = mimeType === "image/jpeg" ? "jpg" : "png";
  if (rawPath === undefined || rawPath === null || rawPath === "") {
    return { path: `screenshots/browser-${options?.now ?? Date.now()}.${defaultExt}` };
  }
  if (typeof rawPath !== "string") {
    return { error: "path must be a relative screenshot image path inside this bot's home." };
  }
  const trimmed = rawPath.trim();
  const normalized = trimmed.replaceAll("\\", "/");
  if (
    !normalized ||
    normalized.length > 200 ||
    hasAsciiControlChars(normalized) ||
    normalized.startsWith("/") ||
    normalized.startsWith("~") ||
    normalized.startsWith("project://")
  ) {
    return { error: "path must be a relative screenshot image path inside this bot's home." };
  }
  const segments = normalized.split("/").filter(Boolean);
  if (
    segments.length === 0 ||
    segments.some((segment) => segment === "." || segment === ".." || segment.startsWith("."))
  ) {
    return { error: "path cannot contain parent traversal or hidden segments." };
  }
  if (options?.teamBotOnly && (segments[0] === "bots" || segments[0] === "shared")) {
    return { error: "Screenshot path must stay inside this bot's own home folder." };
  }
  const joined = segments.join("/");
  if (mimeType === "image/jpeg") {
    if (!/\.jpe?g$/i.test(joined)) {
      return { error: "browser_screenshot path must end with .jpg or .jpeg for JPEG captures." };
    }
  } else if (mimeType === "image/png") {
    if (!/\.png$/i.test(joined)) {
      return { error: "browser_screenshot path must end with .png for PNG captures." };
    }
  } else if (!/\.(?:png|jpe?g)$/i.test(joined)) {
    return { error: "browser_screenshot path must end with .png, .jpg, or .jpeg." };
  }
  return { path: joined };
}

function formatBrowserResult<T extends { fallback?: "computer_act"; error?: string }>(result: T) {
  if (result.fallback === "computer_act") {
    return {
      ...result,
      note: "Page browser could not complete this step. Inspect the current state before continuing with computer_act if available, otherwise request_takeover. Do not replay completed or uncertain actions.",
    };
  }
  return result;
}
