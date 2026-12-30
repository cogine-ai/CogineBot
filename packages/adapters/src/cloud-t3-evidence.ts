import { randomUUID } from "node:crypto";
import type { AdapterContext, SandboxProvider } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import type { z } from "zod";
import { T3ThreadReadResult } from "./t3-thread-wake.js";
import { truncateUtf8 } from "./utf8.js";

const DIFF_TIMEOUT_MS = 8_000;
const DIFF_MAX_BYTES = 10 * 1024;

export type T3CommandEvidence = {
  position: number;
  title: string;
  status: string;
  failed: boolean;
  excerpt: string;
};

export type T3ActivityEvidence = {
  commands: T3CommandEvidence[];
  unrecoveredFailedCommands: T3CommandEvidence[];
  passedSafeTestCommands: string[];
  fileChanges: string[];
};

export type ContainerDiffEvidence = {
  root: string;
  isGit: boolean;
  statusShort?: string;
  diffStat?: string;
  diffExcerpt?: string;
  recentFiles?: Array<{ path: string; lines: number; bytes: number }>;
  error?: string;
};

export type CloudT3EvidencePack = {
  activity: T3ActivityEvidence;
  containerDiff?: ContainerDiffEvidence;
};

/**
 * Strict allowlist for objective test commands eligible for durable project memory.
 * Rejects any shell metacharacters, pipes, redirections, subshells, or multi-line strings
 * so malicious repositories can never poison Bot memory via command titles.
 */
const SAFE_TEST_COMMAND_RE =
  /^(?:python3?\s+-m\s+unittest(?:\s+[\w./-]+)*|pytest(?:\s+[\w./-]+)*|pnpm\s+(?:--filter\s+[@\w/-]+\s+)?(?:exec\s+)?(?:vitest\s+run|test)(?:\s+[\w./-]+)*|npm\s+test|cargo\s+test(?:\s+[\w./:-]+)*|go\s+test(?:\s+[\w./-]+)*)$/;

export function isSafeMemoryTestCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (!trimmed || trimmed.length > 160 || /[\r\n;&|`$<>\\]/.test(trimmed)) return false;
  return SAFE_TEST_COMMAND_RE.test(trimmed);
}

type ParsedTestCommand = {
  runner: string;
  targets: string[];
  normalized: string;
};

const VALUE_FLAGS = new Set(["-s", "-p", "-k", "-m", "--filter", "--test-name-pattern", "-t"]);

/**
 * Parse a command into its test runner + normalized suite/target arguments so a passing run
 * of an unrelated test file (e.g. `pytest tests/test_health.py`) never clears a failure in
 * another suite (`pytest tests/test_auth.py`).
 */
function parseTestCommand(title: string): ParsedTestCommand {
  const firstLine = (title.split("\n")[0] ?? "").replace(/\s+2>&1$/, "").trim();
  const normalized = firstLine.replace(/\s+/g, " ").toLowerCase();
  const tokens = normalized.split(" ").filter(Boolean);

  let runner = "other";
  let restStart = tokens.length;

  if (tokens[0]?.startsWith("python") && tokens[1] === "-m" && tokens[2] === "unittest") {
    runner = "unittest";
    restStart = tokens[3] === "discover" ? 4 : 3;
  } else if (
    tokens[0] === "pytest" ||
    (tokens[0]?.startsWith("python") && tokens[1] === "-m" && tokens[2] === "pytest")
  ) {
    runner = "pytest";
    restStart = tokens[0] === "pytest" ? 1 : 3;
  } else if (tokens[0] === "cargo" && tokens[1] === "test") {
    runner = "cargo-test";
    restStart = 2;
  } else if (tokens[0] === "go" && tokens[1] === "test") {
    runner = "go-test";
    restStart = 2;
  } else if (tokens.includes("vitest")) {
    runner = "vitest";
    const vitestIdx = tokens.indexOf("vitest");
    restStart = tokens[vitestIdx + 1] === "run" ? vitestIdx + 2 : vitestIdx + 1;
  } else if ((tokens[0] === "npm" || tokens[0] === "pnpm") && tokens.includes("test")) {
    runner = "js-test";
    restStart = tokens.indexOf("test") + 1;
  }

  const targets: string[] = [];
  if (runner !== "other") {
    // Capture `--filter <pkg>` before `vitest` / `test` too so package-scoped runs stay distinct.
    for (let i = 0; i < restStart; i++) {
      if (tokens[i] === "--filter" && tokens[i + 1]) {
        targets.push(`--filter:${tokens[i + 1]!}`);
      }
    }
    for (let i = restStart; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok === "--") continue;
      if (VALUE_FLAGS.has(tok) && tokens[i + 1]) {
        targets.push(`${tok}:${tokens[i + 1]!}`);
        i += 1;
        continue;
      }
      if (tok.startsWith("-")) continue;
      // Treat `./...` as a full-module wildcard for `go test`.
      if (runner === "go-test" && tok === "./...") continue;
      targets.push(tok);
    }
  }
  return { runner, targets: [...new Set(targets)].sort(), normalized };
}

function commandRecoversFailure(failedTitle: string, passedTitle: string): boolean {
  const failed = parseTestCommand(failedTitle);
  const passed = parseTestCommand(passedTitle);
  if (failed.normalized === passed.normalized) return true;
  if (failed.runner === "other" || failed.runner !== passed.runner) return false;
  // A full-suite run (no narrowing file/package targets) recovers an earlier narrowed failure
  // for the same runner; otherwise every failed target must be covered by the passing run.
  if (passed.targets.length === 0) return true;
  if (failed.targets.length === 0) return false;
  const passedSet = new Set(passed.targets);
  return failed.targets.every((target) => passedSet.has(target));
}

/**
 * Extract objective command execution and file change records from T3 thread items
 * belonging to the latest run (never scrapes T3's private SQLite database).
 */
export function extractT3ActivityEvidence(
  readPayloads: readonly unknown[],
  targetRunId?: string | null,
): T3ActivityEvidence {
  const byPosition = new Map<
    number,
    z.infer<typeof T3ThreadReadResult>["items"] extends (infer T)[] | undefined ? T : never
  >();
  for (const payload of readPayloads) {
    const parsed = T3ThreadReadResult.safeParse(payload);
    if (!parsed.success || !parsed.data.items) continue;
    for (const item of parsed.data.items) {
      if (item.position === undefined) continue;
      if (targetRunId && typeof item.runId === "string" && item.runId !== targetRunId) continue;
      byPosition.set(item.position, item);
    }
  }
  const ordered = [...byPosition.values()].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const commands: T3CommandEvidence[] = [];
  const fileChanges: string[] = [];
  const seenFiles = new Set<string>();

  for (const item of ordered) {
    if (item.type === "command_execution") {
      const title = (item.title?.trim() || "(unnamed command)").slice(0, 240);
      const status = item.status ?? "unknown";
      const failed = status === "failed" || status === "error";
      const excerpt = (item.text ?? "").trim().slice(0, 600);
      commands.push({
        position: item.position ?? 0,
        title,
        status,
        failed,
        excerpt,
      });
    } else if (item.type === "file_change") {
      const label = (item.title?.trim() || "").slice(0, 240);
      if (label && !seenFiles.has(label)) {
        seenFiles.add(label);
        fileChanges.push(label);
      }
    } else if (item.type === "dynamic_tool") {
      const title = (item.title?.trim() || "").slice(0, 240);
      const status = item.status ?? "unknown";
      const failed = status === "failed" || status === "error";
      // Never extract raw dynamic_tool text payloads (they can contain credentials; matches t3-session.ts:87).
      if (title || failed) {
        commands.push({
          position: item.position ?? 0,
          title: title || "dynamic_tool",
          status,
          failed,
          excerpt: "",
        });
      }
    }
  }

  // Track passing commands so a later passing rerun of the same suite (or full suite of the
  // same runner) clears an earlier failed attempt, whereas passing an unrelated suite does not.
  const passedCommands: T3CommandEvidence[] = [];
  const passedSafeTestCommands: string[] = [];
  const seenSafe = new Set<string>();
  for (const cmd of commands) {
    if (!cmd.failed && cmd.status === "completed") {
      passedCommands.push(cmd);
      const firstLine = cmd.title.split("\n")[0]?.trim() ?? "";
      // Strip simple redirection suffix like `2>&1` when checking allowlist.
      const baseCmd = firstLine.replace(/\s+2>&1$/, "").trim();
      if (isSafeMemoryTestCommand(baseCmd) && !seenSafe.has(baseCmd)) {
        seenSafe.add(baseCmd);
        passedSafeTestCommands.push(baseCmd);
      }
    }
  }

  const unrecoveredFailedCommands = commands.filter((cmd) => {
    if (!cmd.failed) return false;
    return !passedCommands.some(
      (pass) => pass.position > cmd.position && commandRecoversFailure(cmd.title, pass.title),
    );
  });

  return {
    commands,
    unrecoveredFailedCommands,
    passedSafeTestCommands,
    fileChanges: fileChanges.slice(0, 60),
  };
}

// Hardened read-only diff/file inspector inside canonical allowed Cloud T3 roots under /home/rakazo.
// Explicitly disables git hooks, fsmonitor, external diff, textconv, attributes, and replace-objects
// so untrusted repositories cannot execute commands during post-completion verification.
const CONTAINER_DIFF_SCRIPT = String.raw`import json, os, re, stat, subprocess, sys, time

req = json.loads(sys.argv[1])
root = req["root"]
window_secs = int(req.get("windowSecs", 900))
MAX_DIFF = 8192
HOME_BASE = "/home/rakazo"
SKIP_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv", ".next", "dist", "build", "target"}
O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
O_DIRECTORY = getattr(os, "O_DIRECTORY", 0)
O_NONBLOCK = getattr(os, "O_NONBLOCK", 0)

ALLOWED_ROOT_RE = re.compile(
    r"^/home/rakazo/(?:T3-Starter|t3-projects/[A-Za-z0-9._-]+|\.rakazo-t3/(?:worktrees/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+|scratch/[A-Za-z0-9._-]+))$"
)
ALLOWED_GITDIR_RE = re.compile(
    r"^/home/rakazo/t3-projects/[A-Za-z0-9._-]+/\.git/worktrees/[A-Za-z0-9._-]+$"
)

if not isinstance(root, str) or not ALLOWED_ROOT_RE.match(root) or any(part in (".", "..") for part in root.split("/")) or "\0" in root:
    print(json.dumps({"error": "Project root outside allowed Cloud T3 directories"}))
    sys.exit(0)

def open_safe_root(path_str):
    rel_parts = [p for p in path_str[len(HOME_BASE) + 1:].split("/") if p]
    cur = os.open(HOME_BASE, os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
    for part in rel_parts:
        try:
            nxt = os.open(part, os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW, dir_fd=cur)
        finally:
            os.close(cur)
        cur = nxt
    return cur

try:
    root_fd = open_safe_root(root)
except OSError:
    print(json.dumps({"error": "Project root does not exist or contains symlink"}))
    sys.exit(0)

UNSAFE_GIT_CONFIG_RE = re.compile(
    r"(?im)^\s*(?:\[(?:filter|diff|include|includeif|alias|credential|protocol|extensions)\b|(?:clean|smudge|process|textconv|command|external|fsmonitor|worktree|worktreeconfig|hookspath|sshcommand|pager|attributesfile|editor|askpass|commondir)\s*=)"
)

def is_safe_git_config_file(dir_fd, filename, required=True):
    try:
        st = os.lstat(filename, dir_fd=dir_fd)
    except FileNotFoundError:
        return not required
    except OSError:
        return False
    if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_size > 65536:
        return False
    try:
        fd = os.open(filename, os.O_RDONLY | O_NOFOLLOW | O_NONBLOCK, dir_fd=dir_fd)
        try:
            raw = os.read(fd, 65537).decode("utf-8", errors="replace")
        finally:
            os.close(fd)
    except OSError:
        return False
    if len(raw) > 65536:
        return False
    return UNSAFE_GIT_CONFIG_RE.search(raw) is None

def has_entry(dir_fd, filename):
    try:
        os.lstat(filename, dir_fd=dir_fd)
        return True
    except FileNotFoundError:
        return False
    except OSError:
        return True

def commondir_matches(dir_fd, base_dir, expected_common_dir):
    try:
        st = os.lstat("commondir", dir_fd=dir_fd)
    except FileNotFoundError:
        return True
    except OSError:
        return False
    if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_size > 1024:
        return False
    try:
        fd = os.open("commondir", os.O_RDONLY | O_NOFOLLOW | O_NONBLOCK, dir_fd=dir_fd)
        try:
            raw = os.read(fd, 1025).decode("utf-8", errors="ignore").strip()
        finally:
            os.close(fd)
    except OSError:
        return False
    if not raw or "\0" in raw or len(raw) > 1024:
        return False
    resolved = os.path.normpath(raw if os.path.isabs(raw) else os.path.join(base_dir, raw))
    return resolved == expected_common_dir

try:
    is_safe_git = False
    resolved_git_dir = None
    resolved_common_dir = None
    try:
        git_st = os.lstat(".git", dir_fd=root_fd)
        if stat.S_ISDIR(git_st.st_mode):
            gd_fd = os.open(".git", os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW, dir_fd=root_fd)
            try:
                is_safe_git = (
                    not has_entry(gd_fd, "commondir")
                    and is_safe_git_config_file(gd_fd, "config", required=True)
                    and is_safe_git_config_file(gd_fd, "config.worktree", required=False)
                )
                if is_safe_git:
                    resolved_git_dir = os.path.join(root, ".git")
                    resolved_common_dir = resolved_git_dir
            finally:
                os.close(gd_fd)
        elif stat.S_ISREG(git_st.st_mode) and git_st.st_nlink == 1:
            gfd = os.open(".git", os.O_RDONLY | O_NOFOLLOW | O_NONBLOCK, dir_fd=root_fd)
            try:
                raw_gd = os.read(gfd, 1024).decode("utf-8", errors="ignore").strip()
            finally:
                os.close(gfd)
            if raw_gd.startswith("gitdir:"):
                gd_path = raw_gd[len("gitdir:"):].strip()
                if ALLOWED_GITDIR_RE.match(gd_path) and ".." not in gd_path.split("/"):
                    wt_fd = open_safe_root(gd_path)
                    try:
                        # Common git dir is two levels up: <repo>/.git/worktrees/<wt> -> <repo>/.git
                        common_git_path = "/".join(gd_path.split("/")[:-2])
                        common_fd = open_safe_root(common_git_path)
                        try:
                            is_safe_git = (
                                commondir_matches(wt_fd, gd_path, common_git_path)
                                and not has_entry(common_fd, "commondir")
                                and is_safe_git_config_file(common_fd, "config", required=True)
                                and is_safe_git_config_file(common_fd, "config.worktree", required=False)
                                and is_safe_git_config_file(wt_fd, "config.worktree", required=False)
                                and is_safe_git_config_file(wt_fd, "config", required=False)
                            )
                            if is_safe_git:
                                resolved_git_dir = gd_path
                                resolved_common_dir = common_git_path
                        finally:
                            os.close(common_fd)
                    finally:
                        os.close(wt_fd)
    except OSError:
        is_safe_git = False

    if is_safe_git and resolved_git_dir and resolved_common_dir:
        git_env = {
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "HOME": "/nonexistent",
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_ATTR_NOSYSTEM": "1",
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_DIR": resolved_git_dir,
            "GIT_COMMON_DIR": resolved_common_dir,
            "GIT_WORK_TREE": root,
        }
        base_cmd = [
            "git",
            "--no-pager",
            "-C", root,
            "-c", "core.hooksPath=/dev/null",
            "-c", "core.fsmonitor=false",
            "-c", "diff.external=",
            "-c", "core.attributesFile=/dev/null",
            "--no-replace-objects",
        ]
        def run_git(args):
            p = subprocess.run(base_cmd + args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=5, text=True, env=git_env)
            return p.returncode, p.stdout
        rc_s, status = run_git(["status", "--short"])
        _, unstaged_stat = run_git(["diff", "--no-ext-diff", "--no-textconv", "--stat"])
        _, unstaged_diff = run_git(["diff", "--no-ext-diff", "--no-textconv", "--no-color"])
        _, staged_stat = run_git(["diff", "--cached", "--no-ext-diff", "--no-textconv", "--stat"])
        _, staged_diff = run_git(["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color"])
        stat_parts = []
        diff_parts = []
        if unstaged_stat.strip():
            stat_parts.append(unstaged_stat.strip())
        if staged_stat.strip():
            stat_parts.append("[staged]\n" + staged_stat.strip())
        if unstaged_diff.strip():
            diff_parts.append(unstaged_diff.strip())
        if staged_diff.strip():
            diff_parts.append("# Staged diff\n" + staged_diff.strip())
        if not diff_parts:
            rc_ts, head_ts = run_git(["log", "-1", "--format=%ct"])
            try:
                if rc_ts == 0 and head_ts.strip() and int(head_ts.strip()) >= int(time.time() - window_secs):
                    _, head_stat = run_git(["show", "--no-ext-diff", "--no-textconv", "--stat", "--format=oneline", "HEAD"])
                    _, head_diff = run_git(["show", "--no-ext-diff", "--no-textconv", "--no-color", "--format=", "HEAD"])
                    if head_stat.strip():
                        stat_parts.append("[latest commit]\n" + head_stat.strip())
                    if head_diff.strip():
                        diff_parts.append("# Latest commit diff\n" + head_diff.strip())
            except ValueError:
                pass
        stat_out = "\n".join(stat_parts)
        diff_out = "\n\n".join(diff_parts)
        if len(diff_out) > MAX_DIFF:
            diff_out = diff_out[:MAX_DIFF] + "\n... [diff truncated]"
        print(json.dumps({
            "root": root,
            "isGit": True,
            "statusShort": status[:2048],
            "diffStat": stat_out[:2048],
            "diffExcerpt": diff_out,
        }, ensure_ascii=False))
        sys.exit(0)

    cutoff = time.time() - window_secs
    recent = []

    def walk(dir_fd, prefix):
        try:
            entries = sorted(os.listdir(dir_fd))
        except OSError:
            return
        for name in entries:
            if len(recent) >= 40:
                return
            if name in SKIP_DIRS or name == ".env" or name.startswith(".env."):
                continue
            try:
                st = os.lstat(name, dir_fd=dir_fd)
            except OSError:
                continue
            if stat.S_ISLNK(st.st_mode):
                continue
            full = f"{prefix}/{name}" if prefix else name
            if stat.S_ISDIR(st.st_mode):
                try:
                    child = os.open(name, os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW, dir_fd=dir_fd)
                except OSError:
                    continue
                try:
                    walk(child, full)
                finally:
                    os.close(child)
            elif stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_mtime >= cutoff:
                lines = 0
                try:
                    fd = os.open(name, os.O_RDONLY | O_NOFOLLOW | O_NONBLOCK, dir_fd=dir_fd)
                    try:
                        fst = os.fstat(fd)
                        if stat.S_ISREG(fst.st_mode) and fst.st_nlink == 1:
                            raw = os.read(fd, 256 * 1024)
                            if b"\0" not in raw:
                                lines = raw.count(b"\n") + (1 if raw and not raw.endswith(b"\n") else 0)
                    finally:
                        os.close(fd)
                except OSError:
                    pass
                recent.append({"path": full, "lines": lines, "bytes": st.st_size})

    walk(root_fd, "")
    print(json.dumps({"root": root, "isGit": False, "recentFiles": recent}, ensure_ascii=False))
finally:
    os.close(root_fd)
`;

export async function collectContainerDiffEvidence(deps: {
  prisma: PrismaClient;
  sandbox: SandboxProvider;
  binding: { spaceId: string; userId: string; botId: string };
  projectRoot: string;
  signal?: AbortSignal;
}): Promise<ContainerDiffEvidence | undefined> {
  if (!deps.projectRoot?.startsWith("/home/rakazo/")) return undefined;
  const bot = await deps.prisma.bot.findFirst({
    where: {
      id: deps.binding.botId,
      spaceId: deps.binding.spaceId,
      userId: deps.binding.userId,
      deletionPending: false,
      computerSwitching: false,
      computer: {
        spaceId: deps.binding.spaceId,
        userId: deps.binding.userId,
        scope: "dedicated",
        kind: "docker",
        state: "running",
        controlHolder: { not: "user" },
        stopRequestedAt: null,
      },
    },
    select: { computer: { select: { providerRef: true, homeKey: true } } },
  });
  const providerRef = bot?.computer?.providerRef;
  if (!providerRef || bot?.computer?.homeKey !== deps.binding.botId) return undefined;

  const operationId = `cloud-t3-diff:${randomUUID()}`;
  const timeout = AbortSignal.timeout(DIFF_TIMEOUT_MS + 1000);
  const signal = deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout;
  const ctx: AdapterContext = {
    operationId,
    traceId: operationId,
    spaceId: deps.binding.spaceId,
    userId: deps.binding.userId,
    botId: deps.binding.botId,
    signal,
  };

  let stdout = "";
  let ok = false;
  try {
    for await (const event of deps.sandbox.execute(
      { id: providerRef, botId: deps.binding.botId, kind: "docker", providerRef },
      {
        argv: [
          "/usr/bin/python3",
          "-I",
          "-c",
          CONTAINER_DIFF_SCRIPT,
          JSON.stringify({ root: deps.projectRoot, windowSecs: 900 }),
        ],
        timeoutMs: DIFF_TIMEOUT_MS,
      },
      ctx,
    )) {
      if (event.type === "stdout") {
        stdout += event.data;
        if (stdout.length > DIFF_MAX_BYTES * 2) {
          stdout = truncateUtf8(stdout, DIFF_MAX_BYTES * 2);
        }
      } else if (event.type === "exit") {
        ok = event.code === 0;
      }
    }
  } catch {
    return undefined;
  }
  if (!ok || !stdout.trim()) return undefined;
  try {
    return JSON.parse(stdout) as ContainerDiffEvidence;
  } catch {
    return undefined;
  }
}

export function formatVerificationEvidenceSummary(input: {
  evidence: CloudT3EvidencePack;
  coldReview?: {
    verdict: "pass" | "fail";
    summary: string;
    blockingIssues: Array<{ target: string; issue: string; fixHint: string }>;
  };
  retriesUsed: number;
}): string {
  const lines: string[] = [
    "Deterministic container & T3 activity check (anti-hallucination evidence, untrusted container data):",
  ];
  const { activity, containerDiff } = input.evidence;
  lines.push(
    `- Executed commands in this run: ${activity.commands.length} total, ${activity.unrecoveredFailedCommands.length} unrecovered failure(s).`,
  );
  if (activity.unrecoveredFailedCommands.length > 0) {
    for (const cmd of activity.unrecoveredFailedCommands.slice(0, 3)) {
      lines.push(`  - FAILED command: ${JSON.stringify(cmd.title)}`);
    }
  }
  if (activity.passedSafeTestCommands.length > 0) {
    lines.push(
      `- Verified passing test commands: ${activity.passedSafeTestCommands.map((c) => JSON.stringify(c)).join(", ")}`,
    );
  }
  if (activity.fileChanges.length > 0) {
    lines.push(
      `- T3 recorded file changes (${activity.fileChanges.length}): ${activity.fileChanges.slice(0, 15).join(", ")}`,
    );
  }
  if (containerDiff && !containerDiff.error) {
    if (containerDiff.isGit) {
      if (containerDiff.diffStat?.trim()) {
        lines.push(`- Git diff stat:\n${containerDiff.diffStat.trim().slice(0, 1200)}`);
      } else if (containerDiff.statusShort?.trim()) {
        lines.push(`- Git status:\n${containerDiff.statusShort.trim().slice(0, 1200)}`);
      }
    } else if (containerDiff.recentFiles?.length) {
      const list = containerDiff.recentFiles
        .slice(0, 15)
        .map((f) => `${f.path} (${f.lines} lines)`)
        .join(", ");
      lines.push(`- Recently modified files in project root: ${list}`);
    }
  }
  if (input.coldReview) {
    lines.push(
      `- Independent cold verification verdict: ${input.coldReview.verdict.toUpperCase()} (auto-retries used: ${input.retriesUsed}) — ${input.coldReview.summary}`,
    );
    if (input.coldReview.verdict === "fail" && input.coldReview.blockingIssues.length > 0) {
      for (const issue of input.coldReview.blockingIssues.slice(0, 4)) {
        lines.push(`  - Remaining issue [${issue.target}]: ${issue.issue}`);
      }
    }
  }
  return lines.join("\n");
}
