import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "vitest";

const describeFast = process.env.VERIFY_PROVIDERS ? describe.skip : describe;
const repoRoot = path.resolve(import.meta.dirname, "../../..");

describeFast("compose installer smoke scripts", () => {
  it("passes every infra/compose/*.smoke.sh", () => {
    const runner = path.resolve(repoRoot, "infra/compose/run-smokes.sh");
    execFileSync("bash", [runner], { cwd: repoRoot, stdio: "pipe" });
  });
});
