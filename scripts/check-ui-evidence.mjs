import { readdirSync, readFileSync } from "node:fs";
import { join, matchesGlob, relative } from "node:path";

// Each group previously required a nonempty upload. Alternatives share one
// requirement. Measurements remain available but cannot replace a screenshot.
const groups = [
  ["conversation-cards-*/b-*.png", "choice-card-*/choice-selection-*.png"],
  ["settings-shell-*/settings-window-*.png"],
  ["markdown-diagram-*/**/markdown-diagram-*.png"],
  ["integration-setup-*/**/integration-brands-*.png"],
  [
    "model-settings-*/**/a1-*.png",
    "model-settings-*/**/chatgpt-plan-*.png",
    "run-failure-*/**/model-policy-*.png",
  ],
  [
    "onboarding-conversation-*/first-run-*.png",
    "onboarding-design-*/ab-*.png",
    "model-skip/onboarding-model-skip-*/first-run-*.png",
  ],
  [
    "bot-crud-*/**/27a-settings-panel.png",
    "bot-crud-*/**/a3-shared-notification-setting.png",
    "bot-crud-*/**/bot-settings-*.png",
    "account-profile-*/**/a5-instructions-conflict.png",
  ],
  [
    "single-bot-chat-layout-*/**/chat-layout-*.png",
    "single-bot-chat-layout-*/**/avatar-colors-*.png",
  ],
  ["bot-workbench-*/bot-workbench-*.png"],
  ["bot-timeline-*/bot-timeline-*.png"],
  ["space-settings-*/**/space-*.png", "group-member-settings-*/**/a4-*.png"],
  ["bot-templates-*/**/a6-*.png"],
  ["messaging-settings-*/**/messaging-channel-delivery.png"],
  ["messaging-settings-*/**/slack-workspace-settings.png"],
  ["run-status-*/**/run-status-*.png"],
  ["failure-recovery-*/**/b5-*.png", "composer-send-failure-*/**/chat-send-pending-*.png"],
  ["account-profile-*/**/a5-*.png"],
  ["openapi-import-*/**/b23-openapi-*.png"],
  ["takeover-release-*/**/b31-takeover-*.png"],
  ["message-jump-*/**/b31-jump-*.png"],
  ["team-computer-*/**/b41-*.png"],
  ["team-computer-*/**/b42-*.png"],
  ["computer-storage-*/**/computer-storage-*.png"],
  ["chat-reliability-*/**/b43-*.png"],
  ["computer-update-*/**/computer-stop-*.png"],
  ["computer-update-*/**/computer-save-*.png"],
  ["computer-update-*/**/computer-active-limit-*.png"],
  ["billing-paywall-*/**/*.png"],
  ["chat-copy-*/**/*.png"],
  ["input-accessibility-*/**/*.png"],
  ["knowledge-panel-*/**/85-knowledge-memory-conflict.png"],
];

// These views also had individual checks. Requiring every view covers the
// corresponding group without a second upload or a weaker wildcard check.
const views = {
  pages: [
    "page-chat-tool",
    "page-chat-card",
    "page-full-screen",
    "page-print",
    "page-updated-below",
    "page-library-menu",
    "page-library-pinned",
    "page-delete-confirm",
    "page-library-empty",
    "page-link-confirm",
    "page-origin-group",
    "page-rejected-context",
  ],
  "github-plugins": [
    "d011-plugin-preview",
    "d011-plugin-preview-320",
    "d011-plugin-installed",
    "d011-plugin-cleanup-failed",
    "d011-plugin-unknown",
    "d011-plugin-member-management",
    "d012-plugin-discovery",
    "d012-plugin-guided",
    "d012-plugin-guided-320",
    "d012-plugin-oauth-uncertain",
    "d012-plugin-oauth-popup",
  ],
  "bot-packages": [
    "d021-package-review",
    "d021-package-review-320",
    "d021-package-skill-conflict",
    "d021-package-imported",
    "d021-package-export",
    "d021-package-unknown",
    "d021-package-recovered",
    "agent-backup-import",
    "d021-package-backup-mcp-review",
    "d021-package-backup-mcp-pending",
    "d021-package-backup-model-key",
    "d021-package-skill-files",
    "d021-package-backup-skill-files",
  ],
  "deployment-transfer": [
    "d022-transfer-target-plan",
    "d022-transfer-source-confirm",
    "d022-transfer-partial-unknown",
    "d022-transfer-status-320",
  ],
  "mcp-results": [
    "mcp-results-default-1280",
    "mcp-results-default-390",
    "mcp-results-existing-1280",
    "mcp-results-existing-390",
  ],
  "t3-session": [
    "t3-session-running-light",
    "t3-session-running-dark",
    "t3-session-completed-light",
    "t3-session-completed-dark",
  ],
};

const { CI_MATRIX, GITHUB_RUN_ID, GITHUB_SHA } = process.env;
const { include } = JSON.parse(CI_MATRIX);
const root = process.argv[2];
const files = new Set();
let shards = 0;
for (const [index, job] of include.entries()) {
  if (job.lane !== "web") continue;
  // Successful jobs survive a failed-only rerun. A repeated shard replaces
  // its own artifact within this run and checkout, never another shard's.
  const dir = join(root, `acceptance-${GITHUB_RUN_ID}-${GITHUB_SHA}-${index}`);
  let count = 0;
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".png")) continue;
    const file = join(entry.parentPath, entry.name);
    const png = readFileSync(file);
    if (
      png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
      png.subarray(-12).toString("hex") !== "0000000049454e44ae426082"
    ) {
      throw new Error(`Invalid PNG in web shard ${index}`);
    }
    files.add(relative(dir, file));
    count++;
  }
  if (!count) throw new Error(`No screenshots in web shard ${index}`);
  shards++;
}
if (!shards) throw new Error("Expected a web matrix");

const required = [...groups];
for (const [spec, names] of Object.entries(views)) {
  for (const name of names) required.push([`${spec}-*/**/${name}.png`]);
}
const paths = [...files];
for (const alternatives of required) {
  if (!alternatives.some((pattern) => paths.some((file) => matchesGlob(file, pattern)))) {
    console.error(`Missing UI evidence: ${alternatives.join(" or ")}`);
    process.exitCode = 1;
  }
}
if (!process.exitCode) {
  console.log(`Verified ${required.length} UI requirements across ${shards} web shards.`);
}
