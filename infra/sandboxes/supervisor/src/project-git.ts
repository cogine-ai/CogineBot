import { once } from "node:events";
import { finished } from "node:stream/promises";
import type Docker from "dockerode";
import { z } from "zod";

export const projectGitSchema = z.strictObject({
  operation: z.enum(["clone", "fetch", "pull"]),
  fullName: z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/),
  accessToken: z
    .string()
    .min(1)
    .max(4096)
    .regex(/^[A-Za-z0-9_=.~-]+$/),
});

// The only networked process has no workspace mount. Its helper reads a private
// tmpfs file, never a command argument, global Git config or inherited variable.
export const cloneBare = String.raw`
set -eu
umask 077
cd /tmp
IFS= read -r token
printf '%s\n' "$token" > /tmp/credential
unset token
trap 'rm -f /tmp/credential /tmp/git-auth' EXIT
export GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_CONFIG_GLOBAL=/dev/null
export EXPECTED_PATH="$1.git"
helper='!f() {
  [ "$1" = get ] || exit 0
  protocol= host= path=
  while IFS= read -r field && [ -n "$field" ]; do
    case "$field" in
      protocol=*) protocol=$(printf %s "$field" | cut -d= -f2-) ;;
      host=*) host=$(printf %s "$field" | cut -d= -f2-) ;;
      path=*) path=$(printf %s "$field" | cut -d= -f2-) ;;
    esac
  done
  [ "$protocol" = https ] && [ "$host" = github.com ] && [ "$path" = "$EXPECTED_PATH" ] || exit 1
  printf "username=x-access-token\npassword="
  cat /tmp/credential
}; f'
# Public repos may never challenge Git. Resolve through the helper up front
# and send Basic auth only to this exact URL, without exposing it via argv.
url="https://github.com/$EXPECTED_PATH"
credentials=$(printf 'url=%s\n\n' "$url" |
  git -c credential.helper= -c credential.useHttpPath=true -c credential.helper="$helper" credential fill)
password=$(printf '%s\n' "$credentials" | sed -n 's/^password=//p')
test -n "$password"
{
  printf '[http "%s"]\n  extraHeader = Authorization: Basic ' "$url"
  printf 'x-access-token:%s' "$password" | base64 -w0
  printf '\n'
} > /tmp/git-auth
unset credentials password
GIT_CONFIG_GLOBAL=/tmp/git-auth git -c http.followRedirects=false clone --bare --quiet "$url" /tmp/source.git
`;

// Only the offline job can see project files, run checkout filters or process
// repository-local config. The temporary transport never becomes the origin.
export const importGit = `
set -eu
repo=$(basename "$1")
url="https://github.com/$1.git"
if [ "$2" = clone ]; then
  test ! -e "$repo" && test ! -L "$repo" || exit 1
  stage=$(mktemp -d ./.git-import.XXXXXXXX)
  trap 'rm -rf -- "$stage"' EXIT
  git clone --no-local --quiet /tmp/source.git "$stage/checkout"
  git -C "$stage/checkout" remote set-url origin "$url"
  mv -nT "$stage/checkout" "$repo"
  test ! -d "$stage/checkout"
else
  test ! -L "$repo" && test -d "$repo/.git" || exit 1
  cd "$repo"
  test "$(git remote get-url origin)" = "$url" || exit 1
  git fetch --quiet /tmp/source.git '+refs/heads/*:refs/remotes/origin/*'
  if [ "$2" = pull ]; then
    branch=$(git symbolic-ref --quiet HEAD)
    test "$(git for-each-ref --format='%(upstream:remotename)' "$branch")" = origin
    upstream=$(git for-each-ref --format='%(upstream:remoteref)' "$branch")
    case "$upstream" in refs/heads/*) ;; *) exit 1 ;; esac
    commit=$(git --git-dir=/tmp/source.git show-ref --verify --hash "$upstream")
    git merge --ff-only "$commit"
  fi
fi
`;

// Docker's archive API cannot see exec-created tmpfs content on all engines.
// Stream only the bare repository, with backpressure, never the helper directory.
export async function transferBare(
  source: Docker.Container,
  job: Docker.Container,
  signal: AbortSignal,
) {
  const options = {
    WorkingDir: "/tmp",
    AttachStdout: true,
    AttachStderr: true,
    abortSignal: signal,
  };
  const pack = await source.exec({ ...options, Cmd: ["/bin/tar", "cf", "-", "source.git"] });
  const unpack = await job.exec({ ...options, Cmd: ["/bin/tar", "xf", "-"], AttachStdin: true });
  const output = await pack.start({ hijack: true, abortSignal: signal });
  const input = await unpack
    .start({ hijack: true, stdin: true, abortSignal: signal })
    .catch((error: unknown) => {
      output.destroy();
      throw error;
    });
  const abort = () => {
    output.destroy();
    input.destroy();
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    input.on("error", () => output.destroy(new Error("Git import failed")));
    input.resume();
    // Docker multiplexes stdout and stderr in eight-byte framed chunks.
    let pending = Buffer.alloc(0);
    for await (const chunk of output) {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 8) {
        const length = pending.readUInt32BE(4);
        if (pending[0] !== 1 || length > 16 * 1024 * 1024) throw new Error("Git archive failed");
        if (pending.length < length + 8) break;
        if (!input.write(pending.subarray(8, 8 + length))) await once(input, "drain", { signal });
        pending = pending.subarray(8 + length);
      }
    }
    if (pending.length) throw new Error("Git archive incomplete");
    const done = finished(input, { writable: false, cleanup: true, signal });
    input.end();
    await done;
    for (const exec of [pack, unpack]) {
      const result = await exec.inspect({ abortSignal: signal });
      if (result.Running || result.ExitCode !== 0) throw new Error("Git transfer failed");
    }
  } finally {
    signal.removeEventListener("abort", abort);
    abort();
  }
}
