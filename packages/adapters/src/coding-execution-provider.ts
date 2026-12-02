export interface CodingExecutionModel {
  providerId: string;
  modelId: string;
  label: string;
  effortLevels: string[];
  defaultEffort?: string;
}

export interface CodingExecutionSelection {
  providerId: string;
  modelId: string;
  effort?: string;
}

export interface CodingExecutionLaunch {
  requestId: string;
  replay?: boolean;
  machineId: string;
  projectId: string;
  selection: CodingExecutionSelection;
  title: string;
  task: string;
  criteria: readonly string[];
  baseRef?: string;
  openPr?: boolean;
}

export interface CodingExecutionHandle {
  machineId: string;
  sessionId: string;
  runId: string;
  detailUrl?: string;
}

export type CodingExecutionCompletion =
  | { state: "pending" }
  | { state: "completed" | "failed" | "cancelled"; output: unknown };

export interface CodingExecutionMachineStatus {
  diskFreeMiB: number;
  oneMinuteLoad: number;
  memoryFreeMiB: number;
}

/** Platform callers own authorization, persistence, and wake delivery. */
export interface CodingExecutionProvider {
  models(
    machineId: string,
    search: string | undefined,
    signal: AbortSignal,
  ): Promise<CodingExecutionModel[]>;
  launch(input: CodingExecutionLaunch, signal: AbortSignal): Promise<CodingExecutionHandle>;
  wait(handle: CodingExecutionHandle, signal: AbortSignal): Promise<CodingExecutionCompletion>;
  probeMachine(
    machineId: string,
    selection: CodingExecutionSelection,
    requestId: string,
    signal: AbortSignal,
  ): Promise<CodingExecutionMachineStatus | undefined>;
}
