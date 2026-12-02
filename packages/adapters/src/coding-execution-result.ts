import { z } from "zod";

const acceptanceStatus = z.enum(["passed", "failed", "unverified"]);
const summaryLine = z
  .string()
  .trim()
  .min(1)
  .max(240)
  .regex(/^[^\r\n]+$/);

const executionOutput = z.strictObject({
  acceptance: z
    .array(z.strictObject({ criterion: z.number().int().min(1), status: acceptanceStatus }))
    .max(8),
  unresolved: z.array(summaryLine).max(4),
  evidence: z.string().max(16_000),
  pullRequest: z
    .strictObject({
      url: z.string().url().max(1024),
      baseBranch: z.string().min(1).max(160),
      head: z.string().regex(/^[a-f0-9]{40}$/i),
      ci: z.enum(["passed", "failed", "pending", "not_run", "skipped", "unverified"]),
    })
    .optional(),
});

export type CodingAcceptanceStatus = z.infer<typeof acceptanceStatus>;

export function codingExecutionOutputSchema() {
  const { $schema: _dialect, ...schema } = z.toJSONSchema(executionOutput, { target: "draft-07" });
  return schema;
}

export function readCodingExecutionResult(criteria: readonly string[], output: unknown) {
  const parsed = executionOutput.safeParse(output);
  const unresolved = parsed.data?.unresolved.map((item) =>
    item.replace(/\b[a-f0-9]{40,64}\b/gi, "[commit]"),
  ) ?? ["The execution did not return a valid result."];
  let missing = false;
  const acceptance = criteria.map((criterion, index) => {
    const rows = parsed.data?.acceptance.filter((row) => row.criterion === index + 1);
    const row = rows?.length === 1 ? rows[0] : undefined;
    missing ||= !row;
    return { criterion, status: row?.status ?? ("unverified" as const) };
  });
  return {
    summary: {
      acceptance,
      unresolved:
        parsed.success && missing
          ? ["Some acceptance criteria lack a clear result.", ...unresolved]
          : unresolved,
    },
    evidence: parsed.data?.evidence ?? null,
    pullRequest: parsed.data?.pullRequest,
  };
}
