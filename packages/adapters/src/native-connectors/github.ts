import { createHash } from "node:crypto";
import type { NativeAction, NativeActionContext } from "./action.js";
import { NativeActionError } from "./action.js";
import type { CollaborationDefinition, Data } from "./collaboration-action.js";
import {
  array,
  collaborationActions,
  identity,
  incomplete,
  invalid,
  object,
  segment,
  select,
} from "./collaboration-action.js";
import contract from "./github.contract.json" with { type: "json" };

const HEADERS = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2026-03-10" };
const ISSUE = [
  "id",
  "node_id",
  "number",
  "title",
  "body",
  "state",
  "state_reason",
  "html_url",
  "user",
  "assignees",
  "labels",
  "comments",
  "created_at",
  "updated_at",
  "closed_at",
  "pull_request",
];
const PULL = [
  ...ISSUE,
  "draft",
  "merged",
  "mergeable",
  "mergeable_state",
  "merged_at",
  "head",
  "base",
  "requested_reviewers",
];
function project(value: unknown, fields: string[]): Data {
  return select(identity(value), fields);
}
function authorize(
  def: CollaborationDefinition,
  context: Pick<NativeActionContext, "principal">,
): void {
  const actor = context.principal.context.actorType;
  if (def.id === "github.branches.create" || def.id === "github.pulls.create") {
    const c = context.principal.context;
    if (
      actor !== "user" ||
      !c.installationId ||
      !Number.isSafeInteger(c.githubRepositoryId) ||
      c.cloudDelivery !== true
    )
      throw new NativeActionError(
        "authorization_required",
        "A selected GitHub App repository and dedicated development computer are required.",
      );
  }
  if (!["installation", "user", "fine_grained_pat"].includes(String(actor)))
    throw new NativeActionError(
      "authorization_required",
      "A verified GitHub installation or user is required.",
    );
  // Fine-grained PAT permissions are not introspectable through /user. Never invent OAuth scopes.
  // GitHub enforces repository permissions on every request. Installation permissions are verified at issuance.
  if (actor === "installation") {
    if (!context.principal.context.installationId)
      throw new NativeActionError(
        "authorization_required",
        "The installation identity is missing.",
      );
    const permissions = object(context.principal.context.githubPermissions);
    const row = contract.actions.find((item) => item.id === def.id)!;
    const allowed = (label: string) => {
      const [key, level] = label.split(":");
      return permissions[key!] === "write" || permissions[key!] === level;
    };
    if (
      row.authorization.acceptedAnyOfPermissions.length &&
      !row.authorization.acceptedAnyOfPermissions.some(allowed)
    )
      throw new NativeActionError(
        "insufficient_scope",
        "This installation has not granted the required repository permission.",
      );
    if (def.id === "github.ci.status" && !["statuses:read", "statuses:write"].some(allowed))
      throw new NativeActionError(
        "insufficient_scope",
        "This installation has not granted commit-status read permission.",
      );
  }
}
export function createGithubActions(): NativeAction[] {
  return collaborationActions(
    contract.actions,
    async (args, run) => {
      const c = run.context.principal.context;
      const memberInstallation = c.actorType === "user" && c.installationId !== undefined;
      if (
        memberInstallation &&
        (typeof c.installationId !== "string" || !/^[1-9]\d*$/.test(c.installationId))
      )
        throw new NativeActionError("authorization_required", "Invalid installation identity.");
      const memberPath = `/user/installations/${String(c.installationId)}/repositories`;
      const name = `${args.owner}/${args.repo}`;
      const listing = run.definition.id === "github.repositories.list";
      const pinned = memberInstallation && c.githubRepositoryId != null;
      let matched: Data | undefined;
      if (memberInstallation && (!listing || pinned)) {
        for (let page = 1; page <= 100; page++) {
          const result = await run.request({
            method: "GET",
            path: memberPath,
            headers: HEADERS,
            query: { page, per_page: 100 },
          });
          for (const item of array(object(result.body).repositories)) {
            const row = identity(item);
            if (pinned && row.id !== c.githubRepositoryId) continue;
            if (
              typeof row.full_name === "string" &&
              (listing || row.full_name.toLowerCase() === name.toLowerCase())
            ) {
              matched = row;
              break;
            }
          }
          if (matched || !/rel="next"/.test(result.headers.get("link") ?? "")) break;
        }
        if (!matched)
          throw new NativeActionError(
            "resource_unavailable",
            "Repository unavailable for this GitHub installation.",
          );
      }
      if (listing) {
        const summarize = (value: unknown) =>
          project(value, [
            "id",
            "node_id",
            "full_name",
            "name",
            "description",
            "private",
            "html_url",
            "default_branch",
            "archived",
            "disabled",
            "visibility",
            "updated_at",
            "pushed_at",
          ]);
        if (matched)
          return run.finish({
            items: Number(args.page ?? 1) === 1 ? [summarize(matched)] : [],
            hasMore: false,
            nextPage: null,
            allPagesRead: Number(args.page ?? 1) === 1,
          });
        const installation = c.actorType === "installation";
        const response = await run.request({
          method: "GET",
          path: memberInstallation
            ? memberPath
            : installation
              ? "/installation/repositories"
              : "/user/repos",
          headers: HEADERS,
          query: {
            per_page: Number(args.per_page ?? 30),
            page: Number(args.page ?? 1),
          },
        });
        const body =
          installation || memberInstallation ? object(response.body).repositories : response.body;
        const items = array(body).map(summarize);
        if (items.some((item) => typeof item.full_name !== "string"))
          return incomplete("GitHub omitted repository names.");
        const hasMore = /rel="next"/.test(response.headers.get("link") ?? "");
        return run.finish({
          items,
          hasMore,
          nextPage: hasMore ? Number(args.page ?? 1) + 1 : null,
          allPagesRead: !args.page && !hasMore,
        });
      }
      if (
        Array.isArray(c.repositoryAllowlist) &&
        !c.repositoryAllowlist.some(
          (repo) => typeof repo === "string" && repo.toLowerCase() === name.toLowerCase(),
        )
      )
        throw new NativeActionError(
          "resource_unavailable",
          "This repository is outside the selected installation grant.",
        );
      // Names can be reassigned after the membership check. Never retry a
      // pinned operation by name if GitHub refuses the numeric route.
      const root = pinned
        ? `/repositories/${segment(c.githubRepositoryId)}`
        : `/repos/${segment(args.owner)}/${segment(args.repo)}`;
      const page = {
        per_page: args.per_page === undefined ? 30 : Number(args.per_page),
        page: args.page === undefined ? 1 : Number(args.page),
      };
      const call = async (
        path: string,
        query?: Record<string, string | number | boolean | undefined>,
      ) => run.request({ method: "GET", path, headers: HEADERS, ...(query ? { query } : {}) });
      const list = async (
        path: string,
        fields: string[],
        query: Record<string, string | number | boolean | undefined>,
      ) => {
        const result = await call(path, query),
          items = array(result.body).map((value) => project(value, fields));
        const hasMore = /rel="next"/.test(result.headers.get("link") ?? "");
        return {
          items,
          hasMore,
          nextPage: hasMore ? page.page + 1 : null,
          allPagesRead: page.page === 1 && !hasMore,
        };
      };
      const id = run.definition.id;
      if (id === "github.branches.create" || id === "github.pulls.create") {
        const baseRef = String(args.base);
        if (
          baseRef.includes("..") ||
          baseRef
            .split("/")
            .some((part) => !part || part.startsWith(".") || part.endsWith(".lock")) ||
          baseRef.endsWith(".")
        )
          return invalid("Use a valid Git base branch.");
        if (args.base === args.branch || !pinned || !run.context.readProjectFile)
          return invalid("Use a new branch and a selected project.");
        const post = (path: string, body: Data) =>
          run.request(
            {
              method: "POST",
              path: root + path,
              headers: HEADERS,
              body,
            },
            true,
            path,
          );
        if (id === "github.pulls.create") {
          const head = object((await call(`${root}/commits/${segment(args.branch)}`)).body);
          if (head.sha !== args.head_sha)
            return invalid("Review the current branch tip before opening a PR.");
          const response = await post("/pulls", {
            ...select(args, ["title", "body", "base"]),
            head: args.branch,
            draft: true,
          });
          const pull = project(response.body, PULL);
          if (
            response.status !== 201 ||
            pull.draft !== true ||
            !Number.isSafeInteger(pull.number) ||
            object(pull.head).sha !== args.head_sha ||
            object(pull.head).ref !== args.branch ||
            object(pull.base).ref !== args.base ||
            typeof pull.html_url !== "string"
          )
            return run.unknown("Check the pull request before retrying.");
          return run.finish(
            { pull: select(pull, ["number", "html_url", "draft", "title"]) },
            { resource_id: pull.id },
          );
        }
        const base = object((await call(`${root}/commits/${segment(args.base)}`)).body);
        if (base.sha !== args.base_sha)
          return invalid("Base moved. Refresh and retest before publishing.");
        const treeSha = object(object(base.commit).tree).sha;
        if (typeof treeSha !== "string" || !/^[0-9a-f]{40}$/.test(treeSha))
          return incomplete("GitHub omitted the base tree.");
        const tree = [];
        let total = 0;
        const paths = new Set<string>();
        for (const file of args.files as { path: string; sha256: string }[]) {
          const key = file.path.toLowerCase();
          if (
            paths.has(key) ||
            key.split("/").some((part) => !/^[a-z0-9_][a-z0-9_.-]*$/.test(part)) ||
            /[.](pem|key|p12|pfx)$/.test(key)
          )
            return invalid("Use distinct, regular project file paths.");
          paths.add(key);
          const bytes = await run.context.readProjectFile(
            `${String(args.repo)}/${file.path}`,
            typeof args.thread_id === "string" ? args.thread_id : undefined,
            name.toLowerCase(),
          );
          total += bytes.length;
          if (
            total > 524288 ||
            bytes.includes(0) ||
            createHash("sha256").update(bytes).digest("hex") !== file.sha256
          )
            return invalid("Check the file hashes and size before publishing.");
          const content = Buffer.from(bytes).toString("utf8");
          if (!Buffer.from(content).equals(bytes))
            return invalid("Only UTF-8 text files are supported.");
          tree.push({ path: file.path, mode: "100644", type: "blob", content });
        }
        const createObject = async (path: string, body: Data) => {
          const result = await post(path, body);
          const sha = object(result.body).sha;
          if (result.status !== 201 || typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha))
            return run.unknown("Check the created Git object before retrying.");
          return sha;
        };
        const nextTree = await createObject("/git/trees", { base_tree: treeSha, tree });
        if (nextTree === treeSha) return invalid("No changes to publish.");
        const sha = await createObject("/git/commits", {
          message: args.message,
          tree: nextTree,
          parents: [args.base_sha],
        });
        const ref = `refs/heads/${String(args.branch)}`;
        await run.checkpoint({ ref, sha });
        const created = await post("/git/refs", { ref, sha });
        if (
          created.status !== 201 ||
          object(created.body).ref !== ref ||
          object(object(created.body).object).sha !== sha
        )
          return run.unknown("Check the branch tip before retrying.");
        return run.finish({ branch: args.branch, sha }, { resource_id: sha });
      }
      if (id === "github.issues.list" || id === "github.pulls.list") {
        const issue = id === "github.issues.list";
        const result = await list(`${root}/${issue ? "issues" : "pulls"}`, issue ? ISSUE : PULL, {
          ...page,
          ...select(args, issue ? ["state", "labels", "since"] : ["state", "head", "base"]),
        } as Record<string, string | number>);
        return run.finish({ ...result, ...(issue ? { includesPullRequestMarkers: true } : {}) });
      }
      if (id === "github.issues.get" || id === "github.pulls.get") {
        const issue = id === "github.issues.get",
          number = issue ? args.issue_number : args.pull_number;
        const result = project(
          (await call(`${root}/${issue ? "issues" : "pulls"}/${segment(number)}`)).body,
          issue ? ISSUE : PULL,
        );
        if (Number(result.number) !== number)
          return incomplete("GitHub returned another issue or pull request.");
        const comments =
          args.includeComments === true
            ? await list(
                `${root}/issues/${segment(number)}/comments`,
                ["id", "node_id", "body", "html_url", "user", "created_at", "updated_at"],
                page,
              )
            : undefined;
        return run.finish({
          [issue ? "issue" : "pull"]: result,
          ...(comments ? { comments } : {}),
        });
      }
      if (id === "github.issues.create" || id === "github.comments.create") {
        const issue = id === "github.issues.create";
        const response = await run.request(
          {
            method: "POST",
            path: issue
              ? `${root}/issues`
              : `${root}/issues/${segment(args.issue_number)}/comments`,
            headers: HEADERS,
            body: select(args, issue ? ["title", "body", "assignees", "labels"] : ["body"]),
          },
          true,
        );
        const resource = project(
          response.body,
          issue ? ISSUE : ["id", "node_id", "body", "html_url", "user", "created_at", "updated_at"],
        );
        if (
          response.status !== 201 ||
          (issue && (!Number.isSafeInteger(resource.number) || Number(resource.number) < 1))
        )
          return run.unknown("GitHub did not confirm the created resource identity.");
        return run.finish(
          { [issue ? "issue" : "comment"]: resource },
          { resource_id: resource.id },
        );
      }
      const ref = segment(args.ref),
        checksResponse = await call(`${root}/commits/${ref}/check-runs`, page),
        checks = object(checksResponse.body);
      const statusResponse = await call(`${root}/commits/${ref}/status`, page),
        status = object(statusResponse.body);
      const checkRuns = array(checks.check_runs).map((value) =>
        project(value, [
          "id",
          "name",
          "status",
          "conclusion",
          "head_sha",
          "details_url",
          "html_url",
          "started_at",
          "completed_at",
        ]),
      );
      const statuses = array(status.statuses).map((value) =>
        project(value, [
          "id",
          "state",
          "context",
          "description",
          "target_url",
          "created_at",
          "updated_at",
        ]),
      );
      if (
        !Number.isSafeInteger(checks.total_count) ||
        Number(checks.total_count) < 0 ||
        !Number.isSafeInteger(status.total_count) ||
        Number(status.total_count) < 0 ||
        typeof status.state !== "string" ||
        typeof status.sha !== "string"
      )
        return incomplete("GitHub omitted CI completeness metadata.");
      const hasMore =
        /rel="next"/.test(
          `${checksResponse.headers.get("link") ?? ""} ${statusResponse.headers.get("link") ?? ""}`,
        ) ||
        Number(checks.total_count) > (page.page - 1) * page.per_page + checkRuns.length ||
        Number(status.total_count) > (page.page - 1) * page.per_page + statuses.length;
      return run.finish({
        checks: { total_count: checks.total_count, check_runs: checkRuns },
        status: { ...select(status, ["sha", "state", "total_count"]), statuses },
        hasMore,
        allPagesRead: page.page === 1 && !hasMore,
        nextPage: hasMore ? page.page + 1 : null,
      });
    },
    authorize,
  );
}
export const githubActions = createGithubActions();
