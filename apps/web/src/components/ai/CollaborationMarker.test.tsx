import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ActiveBotGlyph, CollaborationMarker } from "./CollaborationMarker";

describe("collaboration transcript markers", () => {
  it("shows a left-aligned peer event with its avatar and full label", () => {
    const html = renderToString(
      <CollaborationMarker
        ariaLabel="Message from Research"
        color="#14B8A6"
        identity="research"
        label="Message from"
        peerName="Research"
        onClick={() => undefined}
      />,
    );

    expect(html).toContain('data-testid="peer-receipt-chip"');
    expect(html).toContain('aria-label="Message from Research"');
    expect(html).toContain('class="flex justify-start ps-8"');
    expect(html).toContain('class="flex min-h-8 w-fit max-w-full');
    expect(html).toContain('class="truncate font-medium text-foreground"');
    expect(html).toContain("rakazo-bot-avatar");
    expect(html).toContain(">Message from<");
    expect(html).toContain(">Research<");
    expect(html).not.toContain("{peer}");
    expect(html).not.toContain('data-testid="peer-confidential-badge"');
  });

  it("shows a calm Private badge when a peer receipt is confidential", () => {
    const html = renderToString(
      <CollaborationMarker
        ariaLabel="Messaged Analyst"
        color="#14B8A6"
        identity="analyst"
        label="Messaged"
        peerName="Analyst"
        confidential
        confidentialLabel="Private"
        status="Waiting for reply"
        onClick={() => undefined}
      />,
    );

    expect(html).toContain('data-testid="peer-confidential-badge"');
    expect(html).toContain('aria-label="Messaged Analyst. Private. Waiting for reply"');
    expect(html).toContain(">Private<");
  });

  it("shows the short narration status in the existing working row", () => {
    const html = renderToString(
      <ActiveBotGlyph
        bots={[{ botId: "research", color: "#14B8A6", status: "running" }]}
        label="Research is working"
        narrationStatus="Checking the totals."
      />,
    );
    expect(html).toContain('role="status"');
    expect(html).toContain(">Checking the totals.</span>");
    expect(html).not.toContain('class="sr-only"');
  });

  it("selects companion activity from the existing active run status", () => {
    const html = renderToString(
      <ActiveBotGlyph
        bots={[{ botId: "research", color: "#14B8A6", status: "running" }]}
        label="Research is working"
      />,
    );

    expect(html).toContain('role="status"');
    expect(html).toContain('data-working="true"');
    expect(html).toContain("avatar-activity");
    expect(html).toContain("rakazo-gaze-avatar");
  });
});
