import { Trans, useLingui } from "@lingui/react/macro";
import type { AgentSkillCatalogEntry } from "@rakazo/contracts";
import { BOT_PACKAGE_MAX_SKILLS } from "@rakazo/contracts";
import {
  createBotPackageExport,
  createBotPackageSkills,
  initialBotPackageExport,
  initialBotPackageSkills,
} from "@rakazo/core";
import { Button, Checkbox, Input, Switch } from "@rakazo/ui-web";
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { botCardFieldClass, botSwitchClass } from "../lib/bot-accent";
import { downloadBotPackage } from "../lib/bot-package-file";
import { createSpaceRpc } from "../lib/rpc";
import { BotPackageDocumentView, BotPackageLeftOutList } from "./BotPackageDocumentView";
import { BotPackageSkillsView } from "./BotPackageSkillsView";

type Props = { botId: string; spaceId: string; isCurrent(): boolean };

export function BotPackageSkills({ botId, spaceId, isCurrent }: Props) {
  const [state, setState] = useState(initialBotPackageSkills);
  const manager = useRef<ReturnType<typeof createBotPackageSkills> | null>(null);
  useLayoutEffect(() => {
    let active = true;
    const valid = () => active && isCurrent();
    const client = createSpaceRpc(spaceId, valid);
    setState(initialBotPackageSkills);
    const skills = createBotPackageSkills({
      botId,
      forBot: (input, signal) => client.botPackages.forBot(input, { signal }),
      activateSkill: (input, signal) => client.botPackages.activateSkill(input, { signal }),
      isCurrent: valid,
      changed: setState,
    });
    manager.current = skills;
    void skills.refresh();
    return () => {
      active = false;
      skills.dispose();
      manager.current = null;
    };
  }, [botId, spaceId, isCurrent]);
  if (!state.receipt)
    return state.error ? (
      <Button
        variant="ghost"
        className="text-bot-ink"
        onClick={() => void manager.current?.refresh()}
      >
        <Trans>Check imported skills</Trans>
      </Button>
    ) : null;
  return (
    <BotPackageSkillsView
      receipt={state.receipt}
      busy={state.phase === "loading" || state.phase === "saving"}
      unknown={state.phase === "unknown"}
      error={Boolean(state.error)}
      onRefresh={() => void manager.current?.refresh()}
      onActivate={(id, name) => void manager.current?.activate(id, name)}
    />
  );
}

export function BotPackageTools({ botId, spaceId, isCurrent }: Props) {
  const { t } = useLingui();
  const ids = useId();
  const [state, setState] = useState(initialBotPackageExport);
  const [skills, setSkills] = useState<AgentSkillCatalogEntry[]>([]);
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [includeMemory, setIncludeMemory] = useState(false);
  const [query, setQuery] = useState("");
  const [visible, setVisible] = useState(50);
  const requested = useRef<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [reload, setReload] = useState(0);
  const manager = useRef<ReturnType<typeof createBotPackageExport> | null>(null);
  useLayoutEffect(() => {
    let active = true;
    const valid = () => active && isCurrent();
    const client = createSpaceRpc(spaceId, valid);
    setState(initialBotPackageExport);
    setSelection(new Set());
    setIncludeMemory(false);
    setQuery("");
    setVisible(50);
    requested.current = null;
    const exporter = createBotPackageExport({
      export: (input, signal) => client.botPackages.export(input, { signal }),
      deliver: async (result, signal) =>
        downloadBotPackage(result, () => valid() && !signal.aborted),
      isCurrent: valid,
      changed: setState,
    });
    manager.current = exporter;
    return () => {
      active = false;
      exporter.dispose();
      manager.current = null;
    };
  }, [botId, spaceId, isCurrent]);
  useLayoutEffect(() => {
    let active = true;
    const valid = () => active && isCurrent();
    const client = createSpaceRpc(spaceId, valid);
    setSkills([]);
    setLoading(true);
    setLoadError(false);
    void client.agentSkills
      .list()
      .then((list) => {
        if (valid()) {
          setSkills(list.filter((skill) => skill.source !== "builtin"));
          setLoading(false);
        }
      })
      .catch(() => {
        if (valid()) {
          setLoadError(true);
          setLoading(false);
        }
      });
    return () => {
      active = false;
    };
  }, [spaceId, isCurrent, reload]);
  const busy = state.phase === "exporting" || state.phase === "delivering";
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return skills.filter(
      (skill) => !needle || `${skill.name}\n${skill.description}`.toLowerCase().includes(needle),
    );
  }, [skills, query]);
  const selectionKey = JSON.stringify([includeMemory, [...selection].sort()]);
  function invalidate() {
    requested.current = null;
    manager.current?.invalidate();
  }
  return (
    <section className="space-y-3" data-testid="bot-package-export">
      <label
        htmlFor={`${ids}-memory`}
        className="flex min-h-[50px] items-center justify-between gap-3 text-[15px]"
      >
        <Trans>Include memory</Trans>
        <Switch
          id={`${ids}-memory`}
          checked={includeMemory}
          className={botSwitchClass}
          disabled={busy}
          onCheckedChange={(checked) => {
            invalidate();
            setIncludeMemory(checked);
          }}
        />
      </label>
      <div className="flex items-baseline justify-between gap-2 border-t border-sidebar-border pt-3">
        <h3 className="text-[15px]">
          <Trans>Shared skills (optional)</Trans>
        </h3>
        {selection.size > 0 ? (
          <span className="text-xs text-muted-foreground">
            <Trans>Selected skills: {selection.size}</Trans>
          </span>
        ) : null}
      </div>
      <Input
        aria-label={t`Search shared skills`}
        placeholder={t`Search shared skills`}
        className={`h-10 rounded-xl ${botCardFieldClass}`}
        value={query}
        maxLength={200}
        disabled={busy}
        onChange={(event) => {
          setQuery(event.target.value);
          setVisible(50);
        }}
      />
      {loading ? (
        <p className="text-sm">
          <Trans>Loading…</Trans>
        </p>
      ) : null}
      {loadError ? (
        <div role="alert">
          <p className="text-sm">
            <Trans>Could not load skills.</Trans>
          </p>
          <Button variant="outline" onClick={() => setReload((value) => value + 1)}>
            <Trans>Retry</Trans>
          </Button>
        </div>
      ) : null}
      {filtered.slice(0, visible).map((skill) => (
        <label
          htmlFor={`${ids}-${skill.id}`}
          key={skill.id}
          className="flex min-h-9 items-center gap-3 text-sm"
        >
          <Checkbox
            id={`${ids}-${skill.id}`}
            className="size-[18px] rounded-[6px] border-[1.5px] border-muted-foreground data-checked:border-bot data-checked:bg-bot data-checked:text-bot-foreground dark:bg-transparent dark:data-checked:bg-bot"
            checked={selection.has(skill.id)}
            disabled={
              busy || (!selection.has(skill.id) && selection.size >= BOT_PACKAGE_MAX_SKILLS)
            }
            onCheckedChange={(checked) => {
              invalidate();
              setSelection((prior) => {
                const next = new Set(prior);
                if (checked) next.add(skill.id);
                else next.delete(skill.id);
                return next;
              });
            }}
          />
          <span className="font-mono" dir="auto">
            {skill.name}
          </span>
        </label>
      ))}
      {selection.size > 0 ? (
        <Button
          variant="ghost"
          disabled={busy}
          onClick={() => {
            invalidate();
            setSelection(new Set());
          }}
        >
          <Trans>Clear selection</Trans>
        </Button>
      ) : null}
      {filtered.length > visible ? (
        <Button variant="ghost" disabled={busy} onClick={() => setVisible((value) => value + 50)}>
          <Trans>Show more</Trans>
        </Button>
      ) : null}
      <Button
        className="h-[42px] w-full rounded-xl bg-bot text-[15px] text-bot-foreground hover:bg-bot/90"
        disabled={busy || loading || loadError}
        onClick={() => {
          if (state.phase === "review" && requested.current === selectionKey) {
            void manager.current?.confirm();
            return;
          }
          requested.current = selectionKey;
          void manager.current?.run({ botId, skillIds: [...selection], includeMemory });
        }}
      >
        {state.phase === "exporting" ? (
          <Trans>Exporting…</Trans>
        ) : state.phase === "review" && requested.current === selectionKey ? (
          <Trans>Download package</Trans>
        ) : (
          <Trans>Preview package</Trans>
        )}
      </Button>
      {state.error ? (
        <p role="alert" className="text-sm text-destructive">
          <Trans>Could not export this package.</Trans>
        </p>
      ) : null}
      {state.result && requested.current === selectionKey ? (
        <>
          <BotPackageDocumentView document={state.result.document} />
          <BotPackageLeftOutList items={state.result.leftOut} />
        </>
      ) : null}
    </section>
  );
}
