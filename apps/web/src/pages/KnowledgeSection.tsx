import { Trans, useLingui } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import type { AgentSkill, AgentSkillCatalogEntry, MemoryDocument } from "@rakazo/contracts";
import { formatMemoryMarkdown, toggleBotSkill } from "@rakazo/core";
import { Badge, Button, Skeleton, Switch, Textarea } from "@rakazo/ui-web";
import type { ReactNode } from "react";
import { useEffect, useId, useRef, useState } from "react";
import { TeamMemorySection } from "../components/TeamMemorySection";
import { downloadArtifactBytes } from "../lib/artifact-open";
import { useBoundSpaceId, useSpaceRpc, useSpaceRpcCurrent } from "../lib/space-rpc";

const fieldClass = "mt-2 w-full font-mono text-[13px] leading-relaxed";

function rowClass(open: boolean): string {
  return `h-auto w-full justify-start whitespace-normal px-2.5 py-2.5 text-start ${open ? "bg-muted" : ""}`;
}

/**
 * Bot memory and the current user's skills in this space.
 * User-scoped memory shared across bots lives in the Memory settings overlay.
 */
type SkillSelection = {
  ids: string[] | null;
  pending: boolean;
  change: (ids: string[] | null) => void;
  error: ReactNode;
};

export function KnowledgeSection({
  botId,
  selection,
  onSkillsChange,
  packageSkills,
}: {
  botId: string;
  selection?: SkillSelection;
  onSkillsChange: (skills: AgentSkillCatalogEntry[]) => void;
  packageSkills?: ReactNode;
}) {
  const rpc = useSpaceRpc();
  return (
    <section data-testid="bot-knowledge" className="space-y-3">
      <div>
        <h3 className="mb-2 text-[15px]">
          <Trans>Memory</Trans>
        </h3>
        <MemoryDocumentList
          key={botId}
          load={() => rpc.memory.list({ botId, scope: "bot" })}
          exportFilename="memory.md"
          testId="bot-knowledge-memory"
        />
      </div>
      <div className="space-y-2 border-t border-sidebar-border pt-3">
        <h3 className="text-[15px]">
          <Trans>Shared skills</Trans>
        </h3>
        <AgentSkills selection={selection} onSkillsChange={onSkillsChange} />
        {packageSkills}
      </div>
    </section>
  );
}

export function PersonalMemory({ botId }: { botId: string }) {
  const rpc = useSpaceRpc();
  return (
    <section className="space-y-2 border-t border-sidebar-border py-3">
      <h3 className="font-medium text-sm">
        <Trans>Your private memory</Trans>
      </h3>
      <MemoryDocumentList
        key={botId}
        load={() => rpc.memory.list({ botId, scope: "bot" })}
        exportFilename="memory.md"
        testId="bot-knowledge-memory"
      />
    </section>
  );
}

export function SpaceMemorySection() {
  const spaceId = useBoundSpaceId();
  const rpc = useSpaceRpc();
  return (
    <div className="mt-6" data-testid="space-memory-documents">
      {spaceId && <TeamMemorySection key={spaceId} spaceId={spaceId} />}
      <h3 className="font-medium text-sm">
        <Trans>Your private memory</Trans>
      </h3>
      <MemoryDocumentList
        load={() => rpc.memory.list({ scope: "user" })}
        exportFilename="space-memory.md"
        testId="space-memory-list"
        shared
      />
    </div>
  );
}

function MemoryDocumentList({
  load,
  exportFilename,
  testId,
  shared = false,
}: {
  load: () => Promise<MemoryDocument[]>;
  exportFilename: string;
  testId: string;
  shared?: boolean;
}) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const scopeCurrent = useSpaceRpcCurrent();
  const [loading, setLoading] = useState(true);
  const [docs, setDocs] = useState<MemoryDocument[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [openedRevision, setOpenedRevision] = useState<number>();
  const [conflict, setConflict] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const [reload, setReload] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    const current = ++generation.current;
    setLoading(true);
    setError(null);
    void loadRef
      .current()
      .then((list) => {
        if (!scopeCurrent() || current !== generation.current) return;
        setDocs(list);
        setLoading(false);
      })
      .catch(() => {
        if (!scopeCurrent() || current !== generation.current) return;
        setLoading(false);
        setError(t`Could not load`);
      });
    return () => {
      generation.current += 1;
    };
  }, [t, reload]);

  function openDoc(doc: MemoryDocument) {
    setOpenId(doc.id);
    setOpenedRevision(doc.revision);
    setConflict(false);
    setDraft(doc.content);
    setError(null);
  }

  async function save(doc: MemoryDocument) {
    if (busy || conflict || !scopeCurrent()) return;
    setBusy(true);
    setError(null);
    try {
      const current = generation.current;
      const updated = await rpc.memory.update({
        documentId: doc.id,
        content: draft,
        expectedRevision: openedRevision,
      });
      if (!scopeCurrent() || current !== generation.current) return;
      setDocs((current) => current.map((entry) => (entry.id === updated.id ? updated : entry)));
      setOpenId(null);
    } catch (failure) {
      if (!scopeCurrent()) return;
      if (failure instanceof ORPCError && failure.code === "CONFLICT") {
        setConflict(true);
        return;
      }
      setError(t`Could not save`);
    } finally {
      if (scopeCurrent()) setBusy(false);
    }
  }

  function closeDoc() {
    setOpenId(null);
    if (conflict) {
      setConflict(false);
      setLoading(true);
      setReload((value) => value + 1);
    }
  }

  async function exportMarkdown() {
    if (busy || loading || !scopeCurrent()) return;
    setBusy(true);
    setError(null);
    try {
      // Re-fetch through the section's own loader so the file is current,
      // then sync the list so the export matches what is displayed.
      const current = generation.current;
      const fresh = await loadRef.current();
      if (!scopeCurrent() || current !== generation.current) return;
      generation.current += 1;
      setDocs(fresh);
      const markdown = formatMemoryMarkdown(fresh);
      downloadArtifactBytes(exportFilename, "text/markdown", new TextEncoder().encode(markdown));
    } catch {
      if (!scopeCurrent()) return;
      setError(t`Could not load`);
    } finally {
      if (scopeCurrent()) setBusy(false);
    }
  }

  const exportAction = docs.length ? (
    <Button
      variant="ghost"
      type="button"
      disabled={busy || loading}
      onClick={() => void exportMarkdown()}
      size="sm"
    >
      <Trans>Download as markdown</Trans>
    </Button>
  ) : null;

  return (
    <div data-testid={testId}>
      {shared ? (
        <div className="flex min-h-9 items-center justify-between gap-3">
          <h3 className="text-sm font-semibold">
            <Trans>Shared documents</Trans>
          </h3>
          {exportAction}
        </div>
      ) : null}
      {conflict ? (
        <div role="alert" className="px-2.5 pb-2 text-[13px] text-destructive">
          <Trans>
            This memory changed while you were editing. Copy your draft if needed, then close and
            reopen the document to see the latest version.
          </Trans>
        </div>
      ) : error ? (
        <div className="px-2.5 pb-2 text-[13px] text-destructive">
          {error}
          <Button
            variant="outline"
            disabled={loading || busy}
            onClick={() => {
              if (scopeCurrent()) setReload((value) => value + 1);
            }}
          >
            <Trans>Retry</Trans>
          </Button>
        </div>
      ) : null}
      {loading ? <Skeleton className="h-10 w-full" /> : null}
      {!loading && docs.length === 0 && !error ? (
        <div className="px-2.5 py-1 text-[13.5px] text-muted-foreground">
          <Trans>Nothing remembered yet</Trans>
        </div>
      ) : null}
      {docs.map((doc) => (
        <div key={doc.id}>
          <Button
            variant="ghost"
            type="button"
            disabled={busy || loading || (conflict && openId !== doc.id)}
            onClick={() => (openId === doc.id ? closeDoc() : openDoc(doc))}
            className={rowClass(openId === doc.id)}
          >
            <span className="flex w-full items-baseline justify-between gap-3">
              <span className="min-w-0 truncate font-mono text-[14px] text-foreground" dir="auto">
                {doc.path}
              </span>
              <span className="shrink-0 text-[12px] text-muted-foreground">
                <Trans>rev {doc.revision}</Trans>
              </span>
            </span>
          </Button>
          {openId === doc.id ? (
            <div className="px-2.5 pb-2">
              <Textarea
                aria-label={doc.path}
                disabled={busy}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                rows={Math.min(16, Math.max(4, draft.split("\n").length + 1))}
                className={fieldClass}
                dir="auto"
              />
              <div className="mt-2 flex gap-2">
                <Button
                  variant="ghost"
                  type="button"
                  disabled={busy || conflict || draft === doc.content}
                  onClick={() => void save(doc)}
                  className="rounded-lg bg-muted px-3 py-1.5 text-[13px] text-foreground disabled:opacity-50"
                >
                  <Trans>Save</Trans>
                </Button>
                <Button
                  variant="ghost"
                  type="button"
                  disabled={busy}
                  onClick={closeDoc}
                  className="rounded-lg px-3 py-1.5 text-[13px] text-muted-foreground"
                >
                  <Trans>Cancel</Trans>
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      ))}

      {!shared ? exportAction : null}
    </div>
  );
}

function SkillSourceBadge({ source }: { source: AgentSkillCatalogEntry["source"] }) {
  if (source !== "builtin" && source !== "plugin") return null;
  return (
    <Badge
      variant="secondary"
      className="rounded-full px-1.5 py-0 text-[11px] font-normal text-muted-foreground"
    >
      {source === "builtin" ? <Trans>Built-in</Trans> : <Trans>Plugin</Trans>}
    </Badge>
  );
}

const NEW_SKILL_TEMPLATE = `---
name: my-skill
description: What this skill does and when the agent should use it.
---

Steps the agent should follow.
`;

function AgentSkills({
  selection,
  onSkillsChange,
}: {
  selection?: SkillSelection;
  onSkillsChange: (skills: AgentSkillCatalogEntry[]) => void;
}) {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const scopeCurrent = useSpaceRpcCurrent();
  const [loading, setLoading] = useState(true);
  const allSkillsId = useId();
  const [skills, setSkills] = useState<AgentSkillCatalogEntry[]>([]);
  const [open, setOpen] = useState<AgentSkill | null>(null);
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [conflict, setConflict] = useState(false);
  const generation = useRef(0);
  const requestSequence = useRef(0);

  async function refresh() {
    const current = ++generation.current;
    const list = await rpc.agentSkills.list();
    if (!scopeCurrent() || current !== generation.current) return;
    setSkills(list);
    onSkillsChange(list);
  }

  useEffect(() => {
    const current = ++generation.current;
    void rpc.agentSkills
      .list()
      .then((list) => {
        if (!scopeCurrent() || current !== generation.current) return;
        setSkills(list);
        setLoading(false);
      })
      .catch(() => {
        if (!scopeCurrent() || current !== generation.current) return;
        setSkills([]);
        setLoading(false);
        setError(t`Could not load`);
      });
    return () => {
      generation.current += 1;
      requestSequence.current += 1;
    };
  }, [t]);

  async function openSkill(entry: AgentSkillCatalogEntry) {
    if (busy || !scopeCurrent()) return;
    const current = ++requestSequence.current;
    setCreating(false);
    setConfirmingDelete(false);
    setError(null);
    try {
      const skill = await rpc.agentSkills.get({ skillId: entry.id });
      // A slower response must not clobber a newer selection or a fresh draft.
      if (!scopeCurrent() || current !== requestSequence.current) return;
      setOpen(skill);
      setDraft(skill.content);
    } catch {
      if (!scopeCurrent() || current !== requestSequence.current) return;
      setError(t`Could not load skill`);
    }
  }

  async function closeEditor(reload: boolean) {
    requestSequence.current += 1;
    setOpen(null);
    setCreating(false);
    setConfirmingDelete(false);
    setConflict(false);
    setError(null);
    if (!reload) return;
    setBusy(true);
    try {
      await refresh();
    } catch {
      if (scopeCurrent()) setError(t`Could not load`);
    } finally {
      if (scopeCurrent()) setBusy(false);
    }
  }

  function writeFailed(failure: unknown, fallback: string) {
    if (!scopeCurrent()) return;
    setConfirmingDelete(false);
    if (
      open &&
      failure instanceof ORPCError &&
      (failure.code === "PRECONDITION_FAILED" || failure.code === "NOT_FOUND")
    )
      setConflict(true);
    else setError(fallback);
    setBusy(false);
  }

  async function save() {
    if (busy || conflict || !draft.trim() || !scopeCurrent()) return;
    setBusy(true);
    setError(null);
    try {
      if (creating) {
        await rpc.agentSkills.create({ content: draft });
      } else if (open) {
        await rpc.agentSkills.update({
          skillId: open.id,
          content: draft,
          expectedUpdatedAt: open.updatedAt,
        });
      }
      if (scopeCurrent()) await closeEditor(true);
    } catch (failure) {
      writeFailed(failure, t`Could not save skill`);
    }
  }

  async function remove(skill: AgentSkill) {
    if (busy || conflict || !scopeCurrent()) return;
    if (!confirmingDelete) {
      setConfirmingDelete(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await rpc.agentSkills.remove({ skillId: skill.id, expectedUpdatedAt: skill.updatedAt });
      if (scopeCurrent()) await closeEditor(true);
    } catch (failure) {
      writeFailed(failure, t`Could not delete skill`);
    }
  }

  const editorOpen = creating || open;
  return (
    <div data-testid="bot-knowledge-skills">
      {conflict ? (
        <div role="alert" className="px-2.5 pb-2 text-[13px] text-destructive">
          <Trans>This skill changed. Copy your edits before reopening it.</Trans>
        </div>
      ) : error ? (
        <div className="px-2.5 pb-2 text-[13px] text-destructive">{error}</div>
      ) : null}
      {loading ? <Skeleton className="h-10 w-full" /> : null}
      {selection && !editorOpen ? (
        <>
          <label
            htmlFor={allSkillsId}
            className="flex min-h-10 items-center justify-between gap-3 px-2.5 text-sm"
          >
            <Trans>Use all shared skills</Trans>
            <Switch
              id={allSkillsId}
              disabled={selection.pending || loading}
              checked={selection.ids === null}
              onCheckedChange={(all) => selection.change(all ? null : [])}
            />
          </label>
          {selection.error}
        </>
      ) : null}
      {!loading && skills.length === 0 && !editorOpen && !error ? (
        <div className="px-2.5 py-1 text-[13.5px] text-muted-foreground">
          <Trans>No skills yet</Trans>
        </div>
      ) : null}
      {!editorOpen
        ? skills.map((entry) => (
            <div key={entry.id} className="flex items-center gap-2 pe-2.5">
              <Button
                variant="ghost"
                type="button"
                disabled={busy}
                onClick={() => void openSkill(entry)}
                className={`${rowClass(false)} block min-w-0 flex-1`}
              >
                <span className="flex w-full items-center justify-between gap-3">
                  <span className="min-w-0 truncate text-[14px] text-foreground" dir="auto">
                    {entry.name}
                  </span>
                  <SkillSourceBadge source={entry.source} />
                </span>
                <span
                  className="mt-0.5 block truncate text-[12.5px] text-muted-foreground"
                  dir="auto"
                >
                  {entry.description}
                </span>
              </Button>
              {selection?.ids ? (
                <Switch
                  aria-label={entry.name}
                  checked={selection.ids.includes(entry.id)}
                  disabled={selection.pending || busy}
                  onCheckedChange={(enabled) =>
                    selection.change(toggleBotSkill(selection.ids ?? [], entry.id, enabled))
                  }
                />
              ) : null}
            </div>
          ))
        : null}
      {editorOpen ? (
        <div className="px-2.5 pb-2">
          {open ? (
            <div className="flex items-center gap-2 pb-1">
              <div className="min-w-0 truncate text-[14px] text-foreground" dir="auto">
                {open.name}
              </div>
              <SkillSourceBadge source={open.source} />
            </div>
          ) : null}
          <Textarea
            aria-label="SKILL.md"
            disabled={busy}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            rows={Math.min(20, Math.max(8, draft.split("\n").length + 1))}
            readOnly={Boolean(open?.readOnly)}
            className={fieldClass}
            dir="auto"
          />
          <div className="mt-2 flex items-center gap-2">
            {!open?.readOnly ? (
              <Button
                variant="ghost"
                type="button"
                disabled={
                  busy || conflict || !draft.trim() || (!creating && draft === open?.content)
                }
                onClick={() => void save()}
                className="rounded-lg bg-muted px-3 py-1.5 text-[13px] text-foreground disabled:opacity-50"
              >
                <Trans>Save</Trans>
              </Button>
            ) : null}
            <Button
              variant="ghost"
              type="button"
              disabled={busy}
              onClick={() => void closeEditor(conflict)}
              className="rounded-lg px-3 py-1.5 text-[13px] text-muted-foreground"
            >
              {open?.readOnly ? <Trans>Close</Trans> : <Trans>Cancel</Trans>}
            </Button>
            {open && !open.readOnly ? (
              <Button
                variant="ghost"
                type="button"
                disabled={busy || conflict}
                onClick={() => void remove(open)}
                className={`ms-auto rounded-lg px-3 py-1.5 text-[13px] ${
                  confirmingDelete ? "bg-destructive/10 text-destructive" : "text-destructive"
                }`}
              >
                {confirmingDelete ? <Trans>Confirm delete</Trans> : <Trans>Delete</Trans>}
              </Button>
            ) : null}
          </div>
        </div>
      ) : (
        <Button
          variant="ghost"
          type="button"
          disabled={busy}
          onClick={() => {
            requestSequence.current += 1;
            setOpen(null);
            setCreating(true);
            setConfirmingDelete(false);
            setDraft(NEW_SKILL_TEMPLATE);
            setError(null);
          }}
          className="mt-2 px-2.5 text-[13px] text-muted-foreground hover:text-foreground"
        >
          <Trans>New skill</Trans>
        </Button>
      )}
    </div>
  );
}
