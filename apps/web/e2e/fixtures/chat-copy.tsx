import { setupI18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { ChatMarkdown } from "@rakazo/chat-ui/web";
import { createRoot } from "react-dom/client";
import { MessageHoverActions } from "../../src/pages/shell/MessageView";
import "../../src/styles.css";

const i18n = setupI18n({ locale: "en", messages: { en: {} } });

createRoot(document.getElementById("root")!).render(
  <I18nProvider i18n={i18n}>
    <main className="mx-auto max-w-xl p-8">
      <div className="group/message relative">
        <p>Example message</p>
        <MessageHoverActions
          message={{
            id: "example-message",
            threadId: "example-thread",
            seq: 1,
            role: "user",
            blocks: [{ kind: "text", text: "Example message" }],
            createdAt: "2026-01-01T00:00:00Z",
          }}
          side="end"
          onReply={() => {}}
          onReact={async () => {}}
        />
      </div>
      <ChatMarkdown>
        {"```js\nconst n = 7;\n```\n\n| Item | Qty |\n| --- | --- |\n| Pear | 7 |"}
      </ChatMarkdown>
      <textarea aria-label="Paste verification" />
    </main>
  </I18nProvider>,
);
