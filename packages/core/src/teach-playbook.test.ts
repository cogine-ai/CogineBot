import { describe, expect, it } from "vitest";
import {
  buildPlaybookFromRecording,
  promptInvokesSkill,
  sanitizeTeachRecordingEvent,
} from "./teach-playbook.js";

describe("promptInvokesSkill", () => {
  it("matches an explicit request to run the skill", () => {
    expect(promptInvokesSkill("run Export weekly CRM list", "Export weekly CRM list")).toBe(true);
    expect(promptInvokesSkill("Please use the Export CRM skill now", "Export CRM")).toBe(true);
  });

  it("ignores prompts that only mention the name in passing", () => {
    expect(promptInvokesSkill("export the notes to markdown", "Export")).toBe(false);
    expect(promptInvokesSkill("run the exporter script", "Export")).toBe(false);
    expect(promptInvokesSkill("run a report", "Export weekly CRM list")).toBe(false);
  });

  it("skips prompts that already carry the playbook and very short names", () => {
    expect(promptInvokesSkill("Run taught skill: Export\nSteps:", "Export")).toBe(false);
    expect(promptInvokesSkill("run cs now", "cs")).toBe(false);
    expect(promptInvokesSkill("运行周报", "周报")).toBe(false);
  });

  it("matches Chinese and mixed CJK/English skill invocations without requiring spaces", () => {
    expect(promptInvokesSkill("帮我执行每日后台巡检", "每日后台巡检")).toBe(true);
    expect(promptInvokesSkill("请运行「导出客户周报」", "导出客户周报")).toBe(true);
    expect(promptInvokesSkill("跑一下Export CRM吧", "Export CRM")).toBe(true);
    expect(promptInvokesSkill("请运行导出运行日志", "导出运行日志")).toBe(true);
    expect(promptInvokesSkill("每日后台巡检昨天已经看过了", "每日后台巡检")).toBe(false);
    expect(promptInvokesSkill("导出运行日志昨天已经看过了", "导出运行日志")).toBe(false);
    expect(promptInvokesSkill("请解释使用说明整理的步骤", "使用说明整理")).toBe(false);
    expect(promptInvokesSkill("运行Pro每日巡检", "每日巡检")).toBe(false);
    expect(promptInvokesSkill("运行每日巡检Pro", "每日巡检")).toBe(false);
    expect(promptInvokesSkill("运行每日巡检2", "每日巡检")).toBe(false);
    expect(promptInvokesSkill("运行Exporter脚本", "Export")).toBe(false);
  });
});

describe("buildPlaybookFromRecording", () => {
  it("turns pointer and typing events into steps", () => {
    const playbook = buildPlaybookFromRecording(
      "Export weekly CRM list",
      [
        { at: "2026-01-01T00:00:00.000Z", kind: "pointer", x: 120, y: 40, type: "click" },
        { at: "2026-01-01T00:00:01.000Z", kind: "clipboard", text: "weekly-export.csv" },
      ],
      [{ at: "2026-01-01T00:00:02.000Z", summary: "Export dialog open" }],
    );

    expect(playbook.steps.some((step) => step.includes("Click"))).toBe(true);
    expect(playbook.steps.some((step) => step.includes("weekly-export.csv"))).toBe(true);
    expect(playbook.steps.some((step) => step.includes("Export dialog open"))).toBe(false);
    expect(playbook.howToCheck).toContain("Export dialog open");
    expect(playbook.whenToUse).toContain("Export weekly CRM list");
    expect(playbook.approvalBoundaries.length).toBeGreaterThan(0);
    expect(playbook.failureHandling.length).toBeGreaterThan(0);
  });

  it("fills approval and failure fields when the demo lacked them", () => {
    const playbook = buildPlaybookFromRecording("Save a note", []);
    expect(playbook.approvalBoundaries).toContain("approval");
    expect(playbook.failureHandling).toContain("stop");
    expect(playbook.steps.length).toBeGreaterThan(0);
  });

  it("redacts obvious password-like input", () => {
    const playbook = buildPlaybookFromRecording("Sign in", [
      { at: "2026-01-01T00:00:00.000Z", kind: "clipboard", text: "my-password" },
    ]);
    expect(playbook.steps.join(" ")).toContain("[redacted input]");
  });

  it("coalesces consecutive typed characters and keeps repeated keys", () => {
    const playbook = buildPlaybookFromRecording("Search", [
      { at: "2026-01-01T00:00:00.000Z", kind: "key", key: "b" },
      { at: "2026-01-01T00:00:00.100Z", kind: "key", key: "o" },
      { at: "2026-01-01T00:00:00.200Z", kind: "key", key: "o" },
      { at: "2026-01-01T00:00:00.300Z", kind: "key", key: "k" },
      { at: "2026-01-01T00:00:00.400Z", kind: "key", key: "Enter" },
    ]);
    expect(playbook.steps).toEqual(['Type "book".', "Press key: Enter."]);
  });

  it("keeps spaces typed during a demo", () => {
    const playbook = buildPlaybookFromRecording("Search", [
      { at: "2026-01-01T00:00:00.000Z", kind: "key", key: "h" },
      { at: "2026-01-01T00:00:00.100Z", kind: "key", key: "i" },
      { at: "2026-01-01T00:00:00.200Z", kind: "key", key: " " },
      { at: "2026-01-01T00:00:00.300Z", kind: "key", key: "t" },
      { at: "2026-01-01T00:00:00.400Z", kind: "key", key: "h" },
      { at: "2026-01-01T00:00:00.500Z", kind: "key", key: "e" },
      { at: "2026-01-01T00:00:00.600Z", kind: "key", key: "r" },
      { at: "2026-01-01T00:00:00.700Z", kind: "key", key: "e" },
    ]);
    expect(playbook.steps).toEqual(['Type "hi there".']);
  });

  it("collapses a run of protected keystrokes into one redacted step", () => {
    const playbook = buildPlaybookFromRecording("Sign in", [
      { at: "2026-01-01T00:00:00.000Z", kind: "key", key: "u" },
      { at: "2026-01-01T00:00:00.100Z", kind: "key", key: "s" },
      { at: "2026-01-01T00:00:00.200Z", kind: "key", key: "e" },
      { at: "2026-01-01T00:00:00.300Z", kind: "key", key: "r" },
      { at: "2026-01-01T00:00:00.400Z", kind: "key", sensitive: true },
      { at: "2026-01-01T00:00:00.500Z", kind: "key", sensitive: true },
      { at: "2026-01-01T00:00:00.600Z", kind: "key", sensitive: true },
      { at: "2026-01-01T00:00:00.700Z", kind: "key", sensitive: true },
      { at: "2026-01-01T00:00:00.800Z", kind: "key", key: "Enter" },
    ]);
    expect(playbook.steps).toEqual([
      'Type "user".',
      'Type "[redacted input]".',
      "Press key: Enter.",
    ]);
  });

  it("never renders the payload of a protected event", () => {
    const playbook = buildPlaybookFromRecording("Sign in", [
      { at: "2026-01-01T00:00:00.000Z", kind: "key", key: "x", sensitive: true },
      { at: "2026-01-01T00:00:00.100Z", kind: "clipboard", text: "hunter2", sensitive: true },
    ]);
    expect(playbook.steps.join(" ")).toContain("[redacted input]");
    expect(playbook.steps.join(" ")).not.toContain("hunter2");
    expect(playbook.steps.join(" ")).not.toContain('"x"');
  });

  it("resumes ordinary typing after a protected run", () => {
    const playbook = buildPlaybookFromRecording("Sign in", [
      { at: "2026-01-01T00:00:00.000Z", kind: "key", sensitive: true },
      { at: "2026-01-01T00:00:00.100Z", kind: "key", sensitive: true },
      { at: "2026-01-01T00:00:00.200Z", kind: "key", key: "o" },
      { at: "2026-01-01T00:00:00.300Z", kind: "key", key: "k" },
    ]);
    expect(playbook.steps).toEqual(['Type "[redacted input]".', 'Type "ok".']);
  });

  it("redacts typed credentials the same way as clipboard input", () => {
    const playbook = buildPlaybookFromRecording("Sign in", [
      { at: "2026-01-01T00:00:00.000Z", kind: "key", key: "p" },
      { at: "2026-01-01T00:00:00.100Z", kind: "key", key: "a" },
      { at: "2026-01-01T00:00:00.200Z", kind: "key", key: "s" },
      { at: "2026-01-01T00:00:00.300Z", kind: "key", key: "s" },
      { at: "2026-01-01T00:00:00.400Z", kind: "key", key: "w" },
      { at: "2026-01-01T00:00:00.500Z", kind: "key", key: "o" },
      { at: "2026-01-01T00:00:00.600Z", kind: "key", key: "r" },
      { at: "2026-01-01T00:00:00.700Z", kind: "key", key: "d" },
    ]);
    expect(playbook.steps.join(" ")).toContain("[redacted input]");
    expect(playbook.steps.join(" ")).not.toContain("password");
  });

  it("coalesces a press-and-release into a click and keeps a drag", () => {
    const click = buildPlaybookFromRecording("Open", [
      { at: "2026-01-01T00:00:00.000Z", kind: "pointer", x: 10, y: 20, type: "down" },
      { at: "2026-01-01T00:00:00.050Z", kind: "pointer", x: 10, y: 20, type: "up" },
    ]);
    expect(click.steps).toEqual(["Click left button at (10, 20)."]);

    const drag = buildPlaybookFromRecording("Move", [
      { at: "2026-01-01T00:00:00.000Z", kind: "pointer", x: 10, y: 20, type: "down" },
      { at: "2026-01-01T00:00:00.050Z", kind: "pointer", x: 80, y: 90, type: "move" },
      { at: "2026-01-01T00:00:00.080Z", kind: "pointer", x: 80, y: 90, type: "up" },
    ]);
    expect(drag.steps).toEqual(["Drag left button from (10, 20) to (80, 90)."]);
  });

  it("records scroll steps from a demo and coalesces consecutive scrolls in one direction", () => {
    const playbook = buildPlaybookFromRecording("Scroll the list", [
      { at: "2026-01-01T00:00:00.000Z", kind: "scroll", type: "down", text: "3" },
    ]);
    expect(playbook.steps).toEqual(["Scroll down 3 times."]);

    const burst = buildPlaybookFromRecording("Scan rows", [
      { at: "2026-01-01T00:00:00.000Z", kind: "scroll", type: "down", text: "2" },
      { at: "2026-01-01T00:00:00.100Z", kind: "scroll", type: "down", text: "4" },
      { at: "2026-01-01T00:00:00.200Z", kind: "scroll", type: "up", text: "2" },
    ]);
    expect(burst.steps).toEqual(["Scroll down 6 times.", "Scroll up 2 times."]);
  });

  it("keeps intermediate snapshot checkpoints as steps without duplicating trailing stop snapshots", () => {
    const playbook = buildPlaybookFromRecording(
      "Export orders",
      [
        { at: "2026-01-01T00:00:00.000Z", kind: "pointer", x: 40, y: 30, type: "click" },
        { at: "2026-01-01T00:00:01.000Z", kind: "snapshot", summary: "Orders table loaded" },
        { at: "2026-01-01T00:00:01.500Z", kind: "snapshot", summary: "Orders table loaded" },
        { at: "2026-01-01T00:00:02.000Z", kind: "pointer", x: 300, y: 80, type: "click" },
        { at: "2026-01-01T00:00:03.000Z", kind: "snapshot", summary: "Export complete" },
      ],
      [{ at: "2026-01-01T00:00:03.000Z", summary: "Export complete" }],
    );
    expect(playbook.steps).toEqual([
      "Click left button at (40, 30).",
      "Confirm screen shows: Orders table loaded.",
      "Click left button at (300, 80).",
    ]);
    expect(playbook.howToCheck).toContain("Export complete");
  });
});

describe("sanitizeTeachRecordingEvent", () => {
  it("strips the captured value from a protected event", () => {
    expect(
      sanitizeTeachRecordingEvent({
        at: "2026-01-01T00:00:00.000Z",
        kind: "clipboard",
        text: "hunter2",
        sensitive: true,
      }),
    ).toEqual({ at: "2026-01-01T00:00:00.000Z", kind: "clipboard", sensitive: true });
    expect(
      sanitizeTeachRecordingEvent({
        at: "2026-01-01T00:00:00.000Z",
        kind: "key",
        key: "x",
        sensitive: true,
      }),
    ).toEqual({ at: "2026-01-01T00:00:00.000Z", kind: "key", sensitive: true });
  });

  it("leaves ordinary events untouched", () => {
    const event = {
      at: "2026-01-01T00:00:00.000Z",
      kind: "clipboard" as const,
      text: "weekly-export.csv",
    };
    expect(sanitizeTeachRecordingEvent(event)).toEqual(event);
  });
});
