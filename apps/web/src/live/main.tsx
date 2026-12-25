import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { createRoot } from "react-dom/client";
import { messages } from "../locales/zh-CN/messages.po";
import { Live } from "./Live";
import "../styles.css";

i18n.loadAndActivate({ locale: "zh-CN", messages: messages as Parameters<typeof i18n.load>[1] });
createRoot(document.getElementById("root")!).render(
  <I18nProvider i18n={i18n}>
    <Live />
  </I18nProvider>,
);
