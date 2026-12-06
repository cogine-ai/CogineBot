import { Trans } from "@lingui/react/macro";
import type { MessageBlock } from "@rakazo/contracts";
import { cloudAgentHttpsUrl } from "@rakazo/core";
import { cn } from "@rakazo/ui-web/lib/utils";
import { Cloud } from "lucide-react";
import { ConversationCard, ConversationCardHeader } from "./ai/ConversationCard";

export function CloudAgentCard({
  block,
}: {
  block: Extract<MessageBlock, { kind: "cloud_agent" }>;
}) {
  const prHref = cloudAgentHttpsUrl(block.prUrl);
  const href = prHref ?? cloudAgentHttpsUrl(block.url);
  const content = (
    <ConversationCard data-testid="cloud-agent-card">
      <ConversationCardHeader
        icon={<Cloud className="size-5" />}
        title={block.title}
        subtitle={prHref ? <Trans>Pull request</Trans> : block.branch}
        trailing={
          <span
            className={cn(
              "shrink-0 text-[13px] font-medium",
              block.status === "failed"
                ? "text-destructive"
                : block.status === "finished"
                  ? "text-success"
                  : "text-muted-foreground",
            )}
          >
            {block.status === "running" ? (
              <Trans>running</Trans>
            ) : block.status === "finished" ? (
              <Trans>finished</Trans>
            ) : block.status === "cancelled" ? (
              <Trans>cancelled</Trans>
            ) : (
              <Trans>failed</Trans>
            )}
          </span>
        }
      />
    </ConversationCard>
  );
  return href ? (
    <a href={href} target="_blank" rel="noreferrer" className="block max-w-full no-underline">
      {content}
    </a>
  ) : (
    content
  );
}
