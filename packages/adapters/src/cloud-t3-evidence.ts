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

/**
 * Normalize a command title into a coarse family key so a later passing rerun of the
 * same test suite clears an earlier failed attempt (normal TDD red -> green flow).
 */
function commandFamilyKey(title: string): string {
  const trimmed = title.trim().toLowerCase();
  if (trimmed.includes("unittest")) return "unittest";
  if (trimmed.includes("pytest")) return "pytest";
  if (trimmed.includes("vitest")) return "vitest";
  if (trimmed.includes("cargo test")) return "cargo-test";
  if (trimmed.includes("go test")) return "go-test";
  if (trimmed.includes("npm test") || trimmed.includes("pnpm test")) return "js-test";
  return trimmed.slice(0, 48);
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

  // Track the latest status of each command family so a failing test followed by a passing rerun
  // is recognized as recovered, whereas a failing command with no later pass stays flagged.
  const latestPassPositionByFamily = new Map<string, number>();
  const passedSafeTestCommands: string[] = [];
  const seenSafe = new Set<string>();
  for (const cmd of commands) {
    if (!cmd.failed && cmd.status === "completed") {
      const family = commandFamilyKey(cmd.title);
      latestPassPositionByFamily.set(family, cmd.position);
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
    const latestPass = latestPassPositionByFamily.get(commandFamilyKey(cmd.title));
    return latestPass === undefined || latestPass < cmd.position;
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
    r"^/home/rakazo/(?:T3-Starter|t3-projects/[A-Za-z0-9._-]+|\.rakazo-t3/worktrees/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+)$"
)
ALLOWED_GITDIR_RE = re.compile(
    r"^/home/rakazo/t3-projects/[A-Za-z0-9._-]+/\.git/worktrees/[A-Za-z0-9._-]+$"
)

if not isinstance(root, str) or not ALLOWED_ROOT_RE.match(root) or ".." in root.split("/") or "\0" in root:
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
    r"(?im)^\s*(?:\[(?:filter|diff|include|includeif|alias|credential|protocol)\b|(?:clean|smudge|process|textconv|command|external|fsmonitor|worktree|hookspath|sshcommand|pager|attributesfile|editor|askpass|commondir)\s*=)"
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

try:
    is_safe_git = False
    resolved_git_dir = None
    try:
        git_st = os.lstat(".git", dir_fd=root_fd)
        if stat.S_ISDIR(git_st.st_mode):
            gd_fd = os.open(".git", os.O_RDONLY | O_DIRECTORY | O_NOFOLLOW, dir_fd=root_fd)
            try:
                is_safe_git = is_safe_git_config_file(gd_fd, "config", required=True)
                if is_safe_git:
                    resolved_git_dir = os.path.join(root, ".git")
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
                                is_safe_git_config_file(common_fd, "config", required=True)
                                and is_safe_git_config_file(wt_fd, "config.worktree", required=False)
                                and is_safe_git_config_file(wt_fd, "config", required=False)
                            )
                            if is_safe_git:
                                resolved_git_dir = gd_path
                        finally:
                            os.close(common_fd)
                    finally:
                        os.close(wt_fd)
    except OSError:
        is_safe_git = False

    if is_safe_git and resolved_git_dir:
        git_env = {
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "HOME": "/nonexistent",
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_ATTR_NOSYSTEM": "1",
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_DIR": resolved_git_dir,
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
        rc_st, stat_out = run_git(["diff", "--no-ext-diff", "--no-textconv", "--stat"])
        rc_d, diff_out = run_git(["diff", "--no-ext-diff", "--no-textconv", "--no-color"])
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
