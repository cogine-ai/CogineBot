import { t } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { ActionApprovalRule, ActionAutoReviewSettings } from "@rakazo/contracts";
import { Button, Label, Switch } from "@rakazo/ui-web";
import { useEffect, useId, useRef, useState } from "react";
import { useSpaceRpc, useSpaceRpcCurrent } from "../lib/space-rpc";
import { errorText } from "../lib/user-error";
import { SettingsGroup, SettingsRow } from "./SettingsGroup";

function describeRule(rule: ActionApprovalRule): string {
  if (rule.effect === "deny") return `${t`Blocked`} · ${rule.matchValue}`;
  if (rule.effect === "require_approval") {
    if (rule.matchKind === "category") {
      if (rule.matchValue === "email") return t`Ask before email actions`;
      if (rule.matchValue === "purchase") return t`Ask before purchase actions`;
      return t`Ask before ${rule.matchValue} actions`;
    }
    if (rule.matchKind === "connector") return t`Ask before ${rule.matchValue} connector`;
    return t`Ask before ${rule.matchValue}`;
  }
  if (rule.matchKind === "category") {
    if (rule.matchValue === "email") return t`Allow email actions without asking`;
    if (rule.matchValue === "purchase") return t`Allow purchase actions without asking`;
    return t`Allow ${rule.matchValue} actions without asking`;
  }
  if (rule.matchKind === "connector") return t`Allow ${rule.matchValue} connector without asking`;
  return t`Allow ${rule.matchValue} without asking`;
}

export function ApprovalRulesSettings() {
  const { t } = useLingui();
  const rpc = useSpaceRpc();
  const scopeCurrent = useSpaceRpcCurrent();
  const generation = useRef(0);
  const autoReviewId = useId();
  const [rules, setRules] = useState<ActionApprovalRule[]>([]);
  const [autoReview, setAutoReview] = useState<ActionAutoReviewSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [savingPreset, setSavingPreset] = useState({ email: false, purchase: false });
  const [savingAutoReview, setSavingAutoReview] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    if (!scopeCurrent()) return;
    const request = ++generation.current;
    setLoading(true);
    setError(null);
    try {
      const [nextRules, nextAutoReview] = await Promise.all([
        rpc.approvalRules.list(),
        rpc.autoReview.get(),
      ]);
      if (!scopeCurrent() || request !== generation.current) return;
      setRules(nextRules);
      setAutoReview(nextAutoReview);
    } catch (err) {
      if (!scopeCurrent() || request !== generation.current) return;
      setError(errorText(err, t`Could not load approval rules`));
    } finally {
      if (scopeCurrent() && request === generation.current) setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
    return () => {
      generation.current++;
    };
  }, [rpc]);

  function preset(matchValue: "email" | "purchase") {
    return rules.find(
      (rule) =>
        rule.effect === "require_approval" &&
        rule.matchKind === "category" &&
        rule.matchValue === matchValue,
    );
  }

  async function setPreset(matchValue: "email" | "purchase", enabled: boolean) {
    if (!scopeCurrent() || loading || savingPreset[matchValue]) return;
    const existing = preset(matchValue);
    if (enabled === Boolean(existing)) return;
    setSavingPreset((current) => ({ ...current, [matchValue]: true }));
    setError(null);
    try {
      if (existing) {
        await rpc.approvalRules.remove({ id: existing.id });
        if (scopeCurrent())
          setRules((current) => current.filter((rule) => rule.id !== existing.id));
        return;
      }
      const saved = await rpc.approvalRules.set({
        effect: "require_approval",
        matchKind: "category",
        matchValue,
      });
      if (!scopeCurrent()) return;
      setRules((current) => [...current, saved]);
    } catch (err) {
      if (!scopeCurrent()) return;
      setError(errorText(err, t`Could not save rule`));
    } finally {
      if (scopeCurrent()) setSavingPreset((current) => ({ ...current, [matchValue]: false }));
    }
  }

  async function removeRule(id: string) {
    if (!scopeCurrent()) return;
    setError(null);
    try {
      await rpc.approvalRules.remove({ id });
      if (!scopeCurrent()) return;
      setRules((current) => current.filter((rule) => rule.id !== id));
    } catch (err) {
      if (!scopeCurrent()) return;
      setError(errorText(err, t`Could not remove rule`));
    }
  }

  async function savePolicy(input: Parameters<typeof rpc.autoReview.set>[0]) {
    if (!scopeCurrent() || loading || savingAutoReview) return;
    setSavingAutoReview(true);
    setError(null);
    try {
      const next = await rpc.autoReview.set(input);
      if (!scopeCurrent()) return;
      setAutoReview(next);
    } catch (err) {
      if (!scopeCurrent()) return;
      setError(errorText(err, t`Could not save Auto Review`));
    } finally {
      if (scopeCurrent()) setSavingAutoReview(false);
    }
  }

  return (
    <div data-testid="action-confirmation-settings" className="pt-5">
      <SettingsGroup title={<Trans>Action confirmations</Trans>}>
        <SettingsRow>
          <span>
            <Trans>Ask before sending external email</Trans>
          </span>
          <Switch
            aria-label={t`Ask before sending external email`}
            checked={Boolean(preset("email"))}
            disabled={loading || savingPreset.email}
            onCheckedChange={(checked) => void setPreset("email", checked)}
          />
        </SettingsRow>
        <SettingsRow>
          <span>
            <Trans>Ask before purchases</Trans>
          </span>
          <Switch
            aria-label={t`Ask before purchases`}
            checked={Boolean(preset("purchase"))}
            disabled={loading || savingPreset.purchase}
            onCheckedChange={(checked) => void setPreset("purchase", checked)}
          />
        </SettingsRow>
        <SettingsRow>
          <span>
            <Trans>Confirm important background actions</Trans>
          </span>
          <Switch
            aria-label={t`Confirm important background actions`}
            checked={autoReview?.confirmBackgroundActions ?? false}
            disabled={loading || savingAutoReview || !autoReview}
            onCheckedChange={(confirmBackgroundActions) =>
              void savePolicy({ confirmBackgroundActions })
            }
          />
        </SettingsRow>
        <SettingsRow>
          <div>
            <Label htmlFor={autoReviewId}>
              <Trans>Flag unexpected actions</Trans>
            </Label>
            {autoReview?.enabled && !autoReview.checkerAvailable ? (
              <p className="mt-1 text-xs text-muted-foreground">
                <Trans>Add a model in Settings to use this.</Trans>
              </p>
            ) : null}
          </div>
          <Switch
            id={autoReviewId}
            data-testid="auto-review-toggle"
            checked={autoReview?.enabled ?? false}
            disabled={loading || savingAutoReview || !autoReview}
            onCheckedChange={(checked) => void savePolicy({ enabled: checked })}
          />
        </SettingsRow>
      </SettingsGroup>
      {error ? (
        <div>
          <p className="mt-3 text-[13px] text-destructive">{error}</p>
          <Button variant="outline" onClick={() => void refresh()} disabled={loading}>
            <Trans>Retry</Trans>
          </Button>
        </div>
      ) : null}
      {loading ? (
        <p className="mt-4 text-[13px] text-muted-foreground">
          <Trans>Loading rules…</Trans>
        </p>
      ) : rules.length > 0 ? (
        <ul className="mt-4 divide-y divide-border">
          {rules
            .filter((rule) => rule.id !== preset("email")?.id && rule.id !== preset("purchase")?.id)
            .map((rule) => (
              <li key={rule.id} className="flex items-center justify-between gap-3 py-2">
                <span className="text-[13.5px] text-foreground/75">{describeRule(rule)}</span>
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-muted-foreground"
                  onClick={() => void removeRule(rule.id)}
                >
                  <Trans>Remove</Trans>
                </Button>
              </li>
            ))}
        </ul>
      ) : null}
    </div>
  );
}
