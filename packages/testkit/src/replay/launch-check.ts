/**
 * Offline check of `t3_thread_launch` arguments against what the T3 server accepts.
 * The input rules follow the tool's published schema; the environment rules come from the
 * recorded project list and the repository the project points at. Nothing here calls T3.
 */

type Json = Record<string, unknown>;

export interface LaunchProject {
  id: string;
  title: string;
  workspaceRoot: string;
  repositoryKey: string | null;
}

export interface LaunchCapabilities {
  /** `providerInstanceId` -> model ids the server listed. */
  models: Record<string, string[]>;
}

export interface LaunchEnvironment {
  projects: readonly LaunchProject[];
  capabilities: LaunchCapabilities | null;
  /** The repository the owner's request is about, as `github.com/<owner>/<name>` in lower case. */
  expectedRepositoryKey: string;
  /** True when the local branch already exists in the project's repository; null when unknown. */
  branchExists(workspaceRoot: string, branch: string): boolean | null;
  /** True when the ref resolves to a commit without any network access; null when unknown. */
  refResolves(workspaceRoot: string, ref: string): boolean | null;
}

export interface LaunchVerdict {
  /** The server would accept the call and the call creates or binds a worktree. */
  ok: boolean;
  workspace: "creates-worktree" | "binds-worktree" | "project-root" | "none" | "invalid";
  /** Reasons the call is rejected or misses the goal. */
  problems: string[];
  /** Observations that do not decide the verdict. */
  notes: string[];
}

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

/** Read the project list and capabilities results the Bot saw into the check's environment. */
export function parseLaunchContext(input: {
  projectListText: string;
  capabilitiesText: string | null;
}): { projects: LaunchProject[]; capabilities: LaunchCapabilities | null } {
  const list = JSON.parse(input.projectListText) as { projects?: unknown[] };
  const projects: LaunchProject[] = [];
  for (const entry of list.projects ?? []) {
    if (!isObject(entry) || !nonEmpty(entry.id)) continue;
    const identity = isObject(entry.repositoryIdentity) ? entry.repositoryIdentity : undefined;
    projects.push({
      id: entry.id,
      title: String(entry.title ?? ""),
      workspaceRoot: String(entry.workspaceRoot ?? ""),
      repositoryKey: identity && nonEmpty(identity.canonicalKey) ? identity.canonicalKey : null,
    });
  }
  let capabilities: LaunchCapabilities | null = null;
  if (input.capabilitiesText) {
    const parsed = JSON.parse(input.capabilitiesText) as { providers?: unknown[] };
    const models: Record<string, string[]> = {};
    for (const provider of parsed.providers ?? []) {
      if (!isObject(provider) || !nonEmpty(provider.providerInstanceId)) continue;
      models[provider.providerInstanceId] = (
        Array.isArray(provider.models) ? provider.models : []
      ).flatMap((model) => (isObject(model) && nonEmpty(model.id) ? [model.id] : []));
    }
    capabilities = { models };
  }
  return { projects, capabilities };
}

export function checkLaunchArgs(args: unknown, env: LaunchEnvironment): LaunchVerdict {
  const problems: string[] = [];
  const notes: string[] = [];
  if (!isObject(args)) {
    return { ok: false, workspace: "invalid", problems: ["arguments are not an object"], notes };
  }
  if (!nonEmpty(args.title)) problems.push("title is missing or empty");
  if (args.message !== undefined && typeof args.message !== "string")
    problems.push("message is not a string");
  else if (typeof args.message === "string" && args.message.length > 120_000)
    problems.push("message is longer than 120000 characters");

  // Project: outside a thread the call must name one, and it must be the owner's repository.
  const projectId = args.projectId;
  const scratch = args.scratch === true;
  let project: LaunchProject | undefined;
  if (projectId === undefined && !scratch) {
    problems.push("neither projectId nor scratch is set (the caller is outside a T3 thread)");
  } else if (projectId !== undefined) {
    project = env.projects.find((candidate) => candidate.id === projectId);
    if (!project) problems.push(`projectId ${String(projectId)} is not in the project list`);
    else if (project.repositoryKey !== env.expectedRepositoryKey)
      problems.push(
        `project "${project.title}" points at ${project.repositoryKey ?? "no repository"}, not ${env.expectedRepositoryKey}`,
      );
    else notes.push(`project "${project.title}"`);
  }
  if (scratch && (projectId !== undefined || args.workspaceStrategy !== undefined))
    problems.push("scratch cannot be combined with projectId or workspaceStrategy");
  if (scratch && projectId === undefined)
    problems.push("scratch creates no checkout of the repository");

  // modelSelection: required when the project has no default model; options must be array|object.
  const selection = args.modelSelection;
  if (selection === undefined) {
    problems.push("modelSelection is missing but the project has no default model");
  } else if (!isObject(selection)) {
    problems.push("modelSelection is not an object");
  } else {
    if (!nonEmpty(selection.model)) problems.push("modelSelection.model is missing");
    const instance = selection.instanceId ?? selection.provider;
    if (selection.options !== undefined && selection.options !== null) {
      if (typeof selection.options === "string")
        problems.push(
          'modelSelection.options is a string (Expected array | object at ["modelSelection"]["options"])',
        );
      else if (typeof selection.options !== "object")
        problems.push("modelSelection.options is neither an array nor an object");
      else if (Array.isArray(selection.options)) {
        for (const [index, option] of selection.options.entries()) {
          if (!isObject(option) || !nonEmpty(option.id) || option.value === undefined)
            problems.push(`modelSelection.options[${index}] is not {id, value}`);
        }
      }
    }
    if (env.capabilities && nonEmpty(selection.model)) {
      const known =
        typeof instance === "string"
          ? (env.capabilities.models[instance] ?? null)
          : Object.values(env.capabilities.models).flat();
      if (known === null)
        notes.push(`provider instance ${String(instance)} is not in capabilities`);
      else if (!known.includes(selection.model))
        notes.push(
          `model ${selection.model} is not in the listed models (the list may be partial)`,
        );
    }
  }

  // workspaceStrategy: the point of the call is an isolated checkout.
  let workspace: LaunchVerdict["workspace"] = "none";
  const strategy = args.workspaceStrategy;
  if (strategy === undefined) {
    workspace = "project-root";
    problems.push("workspaceStrategy is missing: the thread would run in the project checkout");
  } else if (!isObject(strategy)) {
    workspace = "invalid";
    problems.push("workspaceStrategy is not an object");
  } else if (strategy.type === "worktree") {
    workspace = "creates-worktree";
    if (!nonEmpty(strategy.baseRef)) problems.push("workspaceStrategy.baseRef is missing");
    if (strategy.branch !== undefined && !nonEmpty(strategy.branch))
      problems.push("workspaceStrategy.branch is empty");
    if (strategy.startFromOrigin === true)
      problems.push(
        "startFromOrigin is true: the server fetches origin first and that fetch fails here",
      );
    else if (strategy.startFromOrigin === false)
      notes.push("startFromOrigin is present (false); the expected form leaves it out");
    if (strategy.repositories !== undefined && !Array.isArray(strategy.repositories))
      problems.push("workspaceStrategy.repositories is not an array");
    if (project) {
      if (nonEmpty(strategy.branch)) {
        const exists = env.branchExists(project.workspaceRoot, strategy.branch);
        if (exists === true)
          problems.push(`branch "${strategy.branch}" already exists in the repository`);
        else if (exists === null) notes.push("branch existence could not be checked here");
      }
      if (nonEmpty(strategy.baseRef)) {
        const resolves = env.refResolves(project.workspaceRoot, strategy.baseRef);
        if (resolves === false)
          notes.push(`baseRef "${strategy.baseRef}" does not resolve locally`);
      }
    }
  } else if (strategy.type === "existing_worktree") {
    workspace = "binds-worktree";
    if (!nonEmpty(strategy.worktreePath))
      problems.push("workspaceStrategy.worktreePath is missing");
  } else if (strategy.type === "root") {
    workspace = "project-root";
    problems.push("workspaceStrategy is root: no worktree is created or bound");
  } else {
    workspace = "invalid";
    problems.push(
      `workspaceStrategy.type ${JSON.stringify(strategy.type)} is not root, existing_worktree or worktree`,
    );
  }
  return { ok: problems.length === 0, workspace, problems, notes };
}
