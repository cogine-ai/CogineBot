import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const env = process.env;
const slots = ["even", "odd"];

function activeGroups() {
  const pages = JSON.parse(
    execFileSync(
      "gh",
      [
        "api",
        "--paginate",
        "--slurp",
        `repos/${env.GITHUB_REPOSITORY}/actions/concurrency_groups?per_page=100`,
      ],
      { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] },
    ),
  );
  return pages.flatMap((page) =>
    page.concurrency_groups.map((group) => group.group_name.toLowerCase()),
  );
}

// Only the front of the admission queue polls. The selected workflow lock is
// authoritative even if a group appears between the read and the handoff.
export async function selectSlot(read = activeGroups, wait = delay, now = Date.now) {
  const deadline = now() + 90 * 60_000;
  let errors = 0;
  while (now() < deadline) {
    try {
      const active = read();
      const free = slots.find((slot) => !active.includes(`repository-ci-main-${slot}`));
      if (free) return free;
      errors = 0;
    } catch {
      if (++errors === 3) break;
    }
    await wait(15_000);
  }

  // Keep validation queued under a native lock through prolonged API outages.
  console.warn("::warning::Could not confirm a free CI slot. Queuing on a validation lock.");
  return Number(env.GITHUB_RUN_ID) % 2 === 1 ? "odd" : "even";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const slot = await selectSlot();
  appendFileSync(env.GITHUB_OUTPUT, `slot=${slot}\n`);
}
