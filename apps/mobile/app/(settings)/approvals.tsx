import type { ActionApprovalRule, ActionAutoReviewSettings } from "@rakazo/contracts";
import { isBuiltinToolName } from "@rakazo/contracts";
import { escapeApprovalBidi } from "@rakazo/core";
import { Fragment, useState } from "react";
import { SettingsGroup, SettingsRow, SettingsSwitch } from "../../components/settings-group";
import { confirmAction, WorkScreen } from "../../components/work-screen";
import { dateLocaleForUi, t, useI18n } from "../../lib/i18n";
import type { WorkRequest } from "../../lib/use-work-resource";
import { useWorkResource } from "../../lib/use-work-resource";

async function readRules(call: WorkRequest) {
  const [rules, auto, spaces] = await Promise.all([
    call<ActionApprovalRule[]>("approvalRules/list"),
    call<ActionAutoReviewSettings>("autoReview/get"),
    call<{ current: { name: string } }>("spaces/list"),
  ]);
  return { rules, auto, space: spaces.current.name };
}

function describeRule(rule: ActionApprovalRule) {
  const name = escapeApprovalBidi(rule.matchValue);
  const key = name.toLowerCase();
  switch (rule.matchKind) {
    case "site":
      return { title: t("Access {site}", { site: name }) };
    case "connector":
      return { title: t("Actions via {connector}", { connector: name }) };
    case "category":
      if (key === "email") return { title: t("Email actions"), identifier: name };
      if (key === "purchase") return { title: t("Purchase actions"), identifier: name };
      return { title: name };
    case "tool": {
      // Only translate known identifiers, never arbitrary tool names from a server.
      const label = isBuiltinToolName(key) ? t(key) : key;
      if (label !== key) return { title: label, identifier: name };
      return { title: t("Use tool {tool}", { tool: name }) };
    }
  }
}

function removalImpact(effect: ActionApprovalRule["effect"]) {
  switch (effect) {
    case "always_allow":
      return t("This rule will no longer allow the action automatically. Other rules still apply.");
    case "require_approval":
      return t("This rule will no longer require confirmation. Other rules still apply.");
    case "deny":
      return t("This rule will no longer block the action. Other rules still apply.");
  }
}

export default function Approvals() {
  const { t } = useI18n();
  const state = useWorkResource(readRules);
  const [expanded, setExpanded] = useState("");
  const { rules = [], auto, space } = state.data ?? {};
  const effects = {
    deny: t("Block action"),
    require_approval: t("Ask first"),
    always_allow: t("Always allow"),
  };
  const kinds = {
    tool: t("Tool"),
    site: t("Website"),
    category: t("Category"),
    connector: t("Connector"),
  };
  function preset(name: string) {
    return rules.find(
      (r) => r.effect === "require_approval" && r.matchKind === "category" && r.matchValue === name,
    );
  }
  function remove(rule: ActionApprovalRule, presetLabel?: string) {
    const title = rule.effect === "always_allow" ? t("Revoke permission") : t("Remove rule");
    const target = describeRule(rule);
    const subject = presetLabel ?? [target.title, target.identifier].filter(Boolean).join(" · ");
    confirmAction(
      title,
      [space, subject, removalImpact(rule.effect)].join("\n"),
      () =>
        void state.mutate(
          (call) => call("approvalRules/remove", { id: rule.id }),
          () => setExpanded(""),
        ),
      true,
    );
  }
  function toggle(name: string, label: string) {
    const rule = preset(name);
    return (
      <SettingsSwitch
        label={label}
        value={!!rule}
        disabled={state.busy || state.loading}
        onChange={(enabled) => {
          if (enabled === !!rule) return;
          if (rule) remove(rule, label);
          else
            void state.mutate((call) =>
              call("approvalRules/set", {
                effect: "require_approval",
                matchKind: "category",
                matchValue: name,
              }),
            );
        }}
      />
    );
  }
  function group(always: boolean) {
    const email = preset("email");
    const purchase = preset("purchase");
    const rows = rules.filter(
      (r) =>
        (r.effect === "always_allow") === always && r.id !== email?.id && r.id !== purchase?.id,
    );
    return (
      <SettingsGroup label={always ? t("Always allow") : t("Other rules")}>
        {rows.length ? (
          rows.map((rule) => {
            const open = expanded === rule.id;
            const { title, identifier } = describeRule(rule);
            return (
              <Fragment key={rule.id}>
                <SettingsRow
                  accessibilityRole="button"
                  accessibilityState={{ expanded: open }}
                  title={title}
                  chevron={open ? "down" : "right"}
                  detail={[
                    kinds[rule.matchKind],
                    effects[rule.effect],
                    ...(open && identifier ? [identifier] : []),
                    ...(open ? [new Date(rule.createdAt).toLocaleString(dateLocaleForUi())] : []),
                  ].join(" · ")}
                  onPress={() => setExpanded(open ? "" : rule.id)}
                />
                {open ? (
                  <SettingsRow
                    accessibilityRole="button"
                    destructive
                    disabled={state.busy || state.loading}
                    title={always ? t("Revoke permission") : t("Remove rule")}
                    onPress={() => remove(rule)}
                  />
                ) : null}
              </Fragment>
            );
          })
        ) : (
          <SettingsRow title={t("No rules")} />
        )}
      </SettingsGroup>
    );
  }
  return (
    <WorkScreen state={state}>
      <SettingsGroup label={space}>
        {toggle("email", t("Ask before sending email"))}
        {toggle("purchase", t("Ask before purchases"))}
        <SettingsSwitch
          label={t("Confirm important background actions")}
          value={!!auto?.confirmBackgroundActions}
          disabled={!auto || state.busy || state.loading}
          onChange={(confirmBackgroundActions) =>
            void state.mutate((call) => call("autoReview/set", { confirmBackgroundActions }))
          }
        />
        <SettingsSwitch
          label={t("Flag unexpected actions")}
          detail={
            auto?.enabled && !auto.checkerAvailable
              ? t("Add a model in Settings to use this.")
              : undefined
          }
          value={!!auto?.enabled}
          disabled={!auto || state.busy || state.loading}
          onChange={(enabled) => void state.mutate((call) => call("autoReview/set", { enabled }))}
        />
      </SettingsGroup>
      {group(true)}
      {group(false)}
    </WorkScreen>
  );
}
