import type { BotRole } from "@rakazo/contracts";
import { BOT_ROLES } from "@rakazo/contracts";
import { useI18n } from "../lib/i18n";
import { MenuPicker } from "./menu-picker";

export function botRoleLabels(t: (message: string) => string): Record<BotRole, string> {
  return {
    general: t("General"),
    product: t("Product"),
    coding: t("Coding"),
    review: t("Review"),
    testing: t("Testing"),
  };
}

export function BotRolePicker({
  value,
  onChange,
  disabled,
  divider,
}: {
  value: BotRole;
  onChange: (role: BotRole) => void;
  disabled: boolean;
  divider?: boolean;
}) {
  const { t } = useI18n();
  // An unfamiliar server role must not appear as the first menu option.
  if (!BOT_ROLES.includes(value)) return null;
  const labels = botRoleLabels(t);
  return (
    <MenuPicker
      fullWidth
      label={t("Role")}
      value={value}
      disabled={disabled}
      divider={divider}
      choices={BOT_ROLES.map((key) => ({ key, label: labels[key] }))}
      onChange={(key) => {
        const role = BOT_ROLES.find((item) => item === key);
        if (role && !disabled) onChange(role);
      }}
    />
  );
}
