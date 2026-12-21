import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import type { MobileSnapshot } from "./api";

const mobileRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("Android mobile platform contract", () => {
  it("keeps authentication actions reachable while the keyboard is open", () => {
    const signIn = readFileSync(resolve(mobileRoot, "app/sign-in.tsx"), "utf8");
    expect(signIn).toContain("KeyboardAvoidingView");
    expect(signIn).toContain("Keyboard.dismiss");
    expect(signIn).toContain("keyboardDismissMode");
    expect(signIn).toContain("ScrollView");
  });

  it("pins the thread footer above the keyboard and device safe area", () => {
    const config = JSON.parse(readFileSync(resolve(mobileRoot, "app.json"), "utf8"));
    const packageJson = JSON.parse(readFileSync(resolve(mobileRoot, "package.json"), "utf8"));
    const layout = readFileSync(resolve(mobileRoot, "app/_layout.tsx"), "utf8");
    const thread = readFileSync(resolve(mobileRoot, "app/thread.tsx"), "utf8");
    expect(config.expo.android.softwareKeyboardLayoutMode).toBe("resize");
    expect(packageJson.dependencies["react-native-keyboard-controller"]).toBeTruthy();
    expect(layout).toContain("KeyboardProvider");
    expect(thread).toContain('from "react-native-keyboard-controller"');
    expect(thread).toContain("KeyboardAvoidingView");
    expect(thread).toContain('behavior="height"');
    expect(thread).toContain("useHeaderHeight");
    expect(thread).toContain(
      'keyboardVerticalOffset={Platform.OS === "android" ? nativeHeaderHeight : 0}',
    );
    expect(thread).not.toContain("automaticOffset");
    expect(thread).not.toContain("KeyboardStickyView");
    expect(thread).toContain("useSafeAreaInsets");
    expect(thread).toContain("useKeyboardState");
    expect(thread).toContain("keyboardVisible ? 12 : Math.max(insets.bottom + 12, 24)");
  });

  it("requests live-update promotion and exposes its Android settings", () => {
    const nativeRoot = resolve(
      mobileRoot,
      "modules/rakazo-notifications/android/src/main/java/com/rakazo/notifications",
    );
    const service = readFileSync(resolve(nativeRoot, "RakazoNotificationService.kt"), "utf8");
    const module = readFileSync(resolve(nativeRoot, "RakazoNotificationsModule.kt"), "utf8");
    const allowlist = readFileSync(resolve(nativeRoot, "EndpointAllowlist.kt"), "utf8");
    const live = readFileSync(resolve(mobileRoot, "lib/live-notifications.ts"), "utf8");
    const thread = readFileSync(resolve(mobileRoot, "app/thread.tsx"), "utf8");
    expect(service).toContain("android.requestPromotedOngoing");
    expect(service).toContain("liveStatusIcon(primary, avatarStyle)");
    expect(service).toContain('rpc(endpoint, token, spaceId, "me"');
    expect(service).not.toContain("showStarting");
    expect(service).not.toContain("catch (_: IOException) {\n        stop()");
    expect(service).toContain("Expo push owns background completion and attention delivery");
    expect(service).toContain("isAllowedNotificationEndpoint(storage.endpoint)");
    expect(service).toContain("if (!isAllowedNotificationEndpoint(endpoint)) throw IOException");
    expect(module).toContain("android.settings.APP_NOTIFICATION_PROMOTION_SETTINGS");
    expect(module).not.toContain("settings.copy(liveConnection = false)");
    expect(module).toContain("RakazoNotificationService.clearSession(context)");
    expect(module).toContain("isAllowedNotificationEndpoint(endpoint)");
    expect(module).toContain("storage.spaceId = spaceId");
    expect(allowlist).toContain("isAllowedNotificationEndpoint");
    expect(allowlist).toContain('scheme == "https"');
    expect(allowlist).toContain("isLanOrLocalHost");
    expect(live).toContain("normalizeApiBase(endpoint)");
    expect(live).toMatch(
      /export async function resumeLiveNotifications[\s\S]*normalizeApiBase\(endpoint\)[\s\S]*nativeNotifications\.resume\(parsed\.url/,
    );
    expect(service).toContain('connection.setRequestProperty("x-rakazo-space-id", spaceId)');
    expect(service).toContain("storage.spaceId.isBlank()");
    expect(service).toContain("private fun prepareHistorySpace(");
    expect(service).toContain("knownCompleted.clear()");
    expect(service).toContain("alertedAttention.clear()");
    expect(service).toContain("SEEN_RUNS_SPACE_ID");
    expect(service).toContain(
      "getSharedPreferences(STATE_PREFERENCES, MODE_PRIVATE).edit().clear()",
    );
    expect(service).toContain("val generation = synchronized(sessionLock)");
    expect(service).toContain("ACTION_THREAD_CHANGED");
    expect(service).toContain(
      "private fun runIfCurrent(generation: Long, action: () -> Unit): Boolean",
    );
    expect(service).toContain("private fun stopIfCurrent(generation: Long)");
    expect(service).toContain("synchronized(sessionLock)");
    expect(service).toContain("working.filterNot(::isOpenThread)");
    expect(service).toContain("!run.notificationsEnabled || isOpenThread(run)");
    expect(service).toMatch(
      /waiting_input[\s\S]*filter \{ it\.notificationsEnabled \}[\s\S]*alertedAttention\.add/,
    );
    expect(service).toContain(
      "if (openThreadId != null) openThreadId == run.threadId else openBotId == run.botId",
    );
    expect(service).toContain("manager.notify(run.threadId.hashCode(), notification)");
    expect(service).toContain("THREAD_NOTIFICATION_IDS");
    expect(service).toContain("cancel(threadId.hashCode())");
    expect(module).toContain('AsyncFunction("setOpenThread")');
    expect(live).toContain("setOpenNotificationThread");
    expect(thread).toContain("if (!navigation.isFocused() || !notificationThreadId) return");
    expect(thread).toContain("    }, [botId, notificationThreadId]),\n  );");
    expect(service).toContain(
      "fun clearSession(context: Context) {\n      synchronized(sessionLock)",
    );
    expect(service).not.toContain("private fun postCompletion(");
    expect(service).toContain('"coginebot://group-thread?groupId=');
    expect(service).toMatch(/&spaceId=\$\{Uri\.encode\(run\.spaceId\)\}/);
    expect(service).toContain('putString("rakazo.spaceId", run.spaceId)');
    expect(thread).toContain("export default function ThreadRoute()");
    expect(thread).toContain("selectSpace(requestedSpaceId)");
    expect(thread).toContain(
      "threadSpaceSwitchResult(requestedSpaceId, switched, selectedSpaceId())",
    );
    expect(thread).toContain('t("Could not switch spaces")');
    expect(service).toMatch(/&threadId=\$\{Uri\.encode\(run\.threadId\)\}/);
    expect(service).toContain('if (run.groupId != null) put("groupId", run.groupId)');
    expect(service).toContain('if (message.optString("runId") != run.runId) continue');
    expect(service).toContain('if (block.optString("kind") == "handoff") return null');
    expect(service).toContain("run?.threadId?.hashCode() ?: 0");
  });

  it("shows live updates only for working runs and ties the pill to a real bot", () => {
    const service = readFileSync(
      resolve(
        mobileRoot,
        "modules/rakazo-notifications/android/src/main/java/com/rakazo/notifications/RakazoNotificationService.kt",
      ),
      "utf8",
    );
    expect(service).toContain(
      "val working = active.filter(::isWorking).filter { it.notificationsEnabled }",
    );
    expect(service).toMatch(
      /if \(visibleWorking\.isEmpty\(\)\) clearLive\(\) else showLive\(visibleWorking/,
    );
    expect(service).toMatch(
      /private fun showLive\(active: List<RunRecord>[\s\S]*val primary = active\.first\(\)/,
    );
    expect(service).toContain('putString("rakazo.botId", run.botId)');
    expect(service).toMatch(/if \(working\.isEmpty\(\)\) \{[\s\S]*stop\(\)[\s\S]*return[\s\S]*\}/);
  });

  it("keeps markdown boundary checks portable to Android and preserves Unicode whitespace edges", () => {
    const service = readFileSync(
      resolve(
        mobileRoot,
        "modules/rakazo-notifications/android/src/main/java/com/rakazo/notifications/RakazoNotificationService.kt",
      ),
      "utf8",
    );

    // Desktop Java accepts (?U), so a JVM-only regex test would miss Android's
    // ICU parser failure. Keep the exact native source under the Android
    // contract test and exercise the equivalent boundary semantics here.
    const slash = String.fromCharCode(92);
    const quote = String.fromCharCode(34);
    const unicodeWhiteSpaceClass = `${slash}${slash}p{Z}${slash}${slash}u0009-${slash}${slash}u000D${slash}${slash}u0085`;
    expect(service).toContain(
      `private val NON_SPACE_AT_END = Regex(${quote}[^${unicodeWhiteSpaceClass}]${slash}${slash}z${quote})`,
    );
    expect(service).toContain(
      `private val NON_SPACE_AT_START = Regex(${quote}^[^${unicodeWhiteSpaceClass}]${quote})`,
    );
    expect(service).not.toMatch(/Regex\(\s*["']\(\?U\)/);

    const javascriptUnicodeWhiteSpaceClass = `${slash}p{Separator}${slash}u0009-${slash}u000D${slash}u0085`;
    const nonSpaceAtEnd = new RegExp(`[^${javascriptUnicodeWhiteSpaceClass}]$`, "u");
    const nonSpaceAtStart = new RegExp(`^[^${javascriptUnicodeWhiteSpaceClass}]`, "u");
    const unicodeWhiteSpace = [
      "\u0009",
      "\u000A",
      "\u000B",
      "\u000C",
      "\u000D",
      "\u0020",
      "\u0085",
      "\u00A0",
      "\u1680",
      "\u2000",
      "\u2001",
      "\u2002",
      "\u2003",
      "\u2004",
      "\u2005",
      "\u2006",
      "\u2007",
      "\u2008",
      "\u2009",
      "\u200A",
      "\u2028",
      "\u2029",
      "\u202F",
      "\u205F",
      "\u3000",
    ];

    for (const whitespace of unicodeWhiteSpace) {
      expect(nonSpaceAtEnd.test(`text${whitespace}`)).toBe(false);
      expect(nonSpaceAtStart.test(`${whitespace}text`)).toBe(false);
    }
    expect(nonSpaceAtEnd.test("text")).toBe(true);
    expect(nonSpaceAtStart.test("text")).toBe(true);
    // Zero-width space is not in Unicode White_Space and must remain content.
    expect(nonSpaceAtEnd.test("text\u200B")).toBe(true);
    expect(nonSpaceAtStart.test("\u200Btext")).toBe(true);
  });

  it("centers the latest-message control and clears a thread's Android notifications when read", () => {
    const thread = readFileSync(resolve(mobileRoot, "app/thread.tsx"), "utf8");
    const notifications = readFileSync(resolve(mobileRoot, "lib/live-notifications.ts"), "utf8");
    expect(thread).toContain('left: "50%"');
    expect(thread).toContain("dismissThreadNotifications");
    expect(notifications).toContain("getPresentedNotificationsAsync");
    expect(notifications).toContain("dismissNotificationAsync");
  });

  it("renders the per-message transport in every native channel-message path", () => {
    const route = readFileSync(resolve(mobileRoot, "app/thread.tsx"), "utf8");
    const thread = route.includes("const MessageBubble = memo(")
      ? route
      : [
          route,
          readFileSync(resolve(mobileRoot, "components/thread/MessageBubble.tsx"), "utf8"),
        ].join("\n");
    expect(
      thread.match(/messagingProviderLabel\(block\.provider, block\.transport\)/g),
    ).toHaveLength(2);
    expect(thread).toContain(
      "messagingProviderLabel(channelMessage.provider, channelMessage.transport)",
    );
    expect(thread).not.toMatch(/messagingProviderLabel\((?:block|channelMessage)\.provider\)/);
  });

  it("reconciles finished agents and opens ordinary chats at the latest message", () => {
    const thread = readFileSync(resolve(mobileRoot, "app/thread.tsx"), "utf8");
    const scroll = readFileSync(resolve(mobileRoot, "lib/thread-scroll.ts"), "utf8");
    expect(thread).toContain(
      "const currentBotStatus = snap ? snap.run?.status : currentBot?.status",
    );
    expect(thread).toContain("key={threadKey}");
    expect(scroll).toContain('this.contentReady && !this.currentState.detached ? "jump" : null');
  });

  it("attributes the group work phase to the selected active run", () => {
    const thread = readFileSync(resolve(mobileRoot, "app/thread.tsx"), "utf8");
    expect(thread).toContain("selectRunStatus(snap ?? null, runs, false)");
    expect(thread).toContain("member.botId === workStatus?.run.botId");
    expect(thread).toContain("identity={workStatus.run.botId}");
    expect(thread).toContain("accessibilityLabel={workLabel}");
    expect(thread).toContain("<WorkingIndicator label={workLabel} />");
    expect(thread).toContain('run.status !== "waiting_limit"');
  });

  it("keeps send and stop separate while steering active work", () => {
    const thread = readFileSync(resolve(mobileRoot, "app/thread.tsx"), "utf8");
    const composer = readFileSync(resolve(mobileRoot, "components/thread-composer.tsx"), "utf8");
    expect(composer).toContain('accessibilityLabel={t("Send")}');
    expect(composer).toContain('accessibilityLabel={t("Stop")}');
    expect(thread).toMatch(
      /const working =\s*\(inGroup\s*\? runs\.some\(\(run\) => isWorkingStatus\(run\.status\)\)\s*: isWorkingStatus\(currentBotStatus\)\) \|\|\s*quotaWaits\.length > 0/,
    );
    expect(thread).not.toContain("Messages sent now guide the next turn.");
    expect(thread).not.toContain("Steer ");
    expect(thread).not.toContain("steering message");
    expect(thread).toContain('t("Message {name}"');
    expect(thread).toContain("feedback.sendAttempt({");
  });

  // Run the screen handler without loading React Native.
  function stopScreen(groupId?: string) {
    const thread = readFileSync(resolve(mobileRoot, "app/thread.tsx"), "utf8");
    const stopStart = thread.indexOf("async function stop()");
    const stopSource = thread.slice(stopStart, thread.indexOf("const answerMessage", stopStart));
    expect(stopStart).toBeGreaterThan(-1);
    const snap: Pick<MobileSnapshot, "botId" | "groupId" | "threadId" | "memberGrant"> = groupId
      ? { groupId, threadId: "group-thread" }
      : { botId: "bot", threadId: "thread", memberGrant: "grant" };
    const scope = {
      botId: snap.botId,
      groupId,
      snap,
      snapRef: { current: snap },
      readOnly: false,
      sending: false,
      isCurrentTarget: vi.fn(() => true),
      rpc: vi.fn(),
      refresh: vi.fn(),
      stopReplyAnnouncements: vi.fn(),
      setSending: vi.fn(),
      setError: vi.fn(),
      Alert: { alert: vi.fn() },
      t: (text: string) => text,
      errorText: () => "offline",
    };
    const code = ts.transpileModule(`${stopSource}\nreturn stop;`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const stop = new Function(...Object.keys(scope), code)(
      ...Object.values(scope),
    ) as () => Promise<void>;
    return { ...scope, stop };
  }

  it("stops the displayed bot thread with its grant and keeps group stops scoped to the group", async () => {
    const bot = stopScreen();
    await bot.stop();
    expect(bot.rpc).toHaveBeenCalledWith("threads/stop", {
      botId: "bot",
      threadId: "thread",
      memberGrant: "grant",
    });
    expect(bot.refresh).toHaveBeenCalledOnce();

    const group = stopScreen("group");
    await group.stop();
    expect(group.rpc).toHaveBeenCalledWith("threads/stop", { groupId: "group" });
  });

  it("ignores a late stop after switching threads or reopening with a new grant", async () => {
    const screen = stopScreen();
    const stopped = screen.stop();
    screen.snapRef.current = { ...screen.snap, threadId: "another" };
    await stopped;
    expect(screen.refresh).not.toHaveBeenCalled();

    const reopened = stopScreen();
    reopened.rpc.mockRejectedValueOnce(new Error("offline"));
    const failed = reopened.stop();
    reopened.snapRef.current = { ...reopened.snap, memberGrant: "new" };
    await failed;
    expect(reopened.Alert.alert).not.toHaveBeenCalled();
  });

  it("reports stop and refresh failures only in the originating chat", async () => {
    const screen = stopScreen();
    screen.rpc.mockRejectedValueOnce(new Error("offline"));
    await screen.stop();
    expect(screen.Alert.alert).toHaveBeenCalledWith("Failed to stop work", "offline");
    expect(screen.refresh).not.toHaveBeenCalled();

    screen.refresh.mockRejectedValueOnce(new Error("offline"));
    await screen.stop();
    expect(screen.setError).toHaveBeenCalledWith(
      "Work stopped, but the thread could not refresh: {detail}",
    );

    screen.refresh.mockImplementationOnce(() => {
      screen.isCurrentTarget.mockReturnValue(false);
      throw new Error("offline");
    });
    await screen.stop();
    expect(screen.setError).toHaveBeenCalledOnce();
  });

  it("clears the unchanged composer only after preparing the scoped optimistic send", () => {
    const thread = readFileSync(resolve(mobileRoot, "app/thread.tsx"), "utf8");
    const send = thread.slice(
      thread.indexOf("async function send()"),
      thread.indexOf("async function deliver"),
    );
    expect(send.indexOf("await prepareUnsentSends()")).toBeLessThan(
      send.indexOf("feedback.sendAttempt("),
    );
    expect(send.indexOf("feedback.sendAttempt(")).toBeLessThan(
      send.indexOf("composerRef.current?.reset()"),
    );
    expect(send.indexOf("composerRef.current?.reset()")).toBeLessThan(
      send.indexOf("await deliver(attempt)"),
    );
    expect(send).toContain(
      "JSON.stringify(submitted) !== JSON.stringify(composerRef.current?.snapshot())",
    );
    expect(thread).toContain("onRetry={() => void deliver(attempt, true)}");
  });

  it("offers Voice settings when speaking has no configured provider", () => {
    const thread = readFileSync(resolve(mobileRoot, "app/thread.tsx"), "utf8");
    const speaking = thread.slice(
      thread.indexOf("void speakQueue(items)"),
      thread.indexOf("async function startVoiceCall()"),
    );
    expect(speaking).toMatch(
      /if \(!spoken\)\s*Alert\.alert\(t\("Could not speak"\), t\("Add a voice provider in Voice settings\."\), \[\s*\{ text: t\("Cancel"\), style: "cancel" \},\s*\{ text: t\("Open Voice"\), onPress: \(\) => router\.push\("\/voice"\) \},\s*\]\)/,
    );
    expect(speaking).toContain(
      'Alert.alert(t("Could not speak"), errorText(err, t("Try again.")))',
    );
    expect(readFileSync(resolve(mobileRoot, "app/(settings)/voice.tsx"), "utf8")).toContain(
      "export default",
    );
  });

  it("shows agent notification silence in the menu, inbox avatar, and DM header only", () => {
    const index = readFileSync(resolve(mobileRoot, "app/index.tsx"), "utf8");
    const thread = readFileSync(resolve(mobileRoot, "app/thread.tsx"), "utf8");
    const avatar = readFileSync(resolve(mobileRoot, "components/bot-avatar.tsx"), "utf8");
    const menu = readFileSync(resolve(mobileRoot, "lib/inbox-organization.ts"), "utf8");
    expect(menu).toContain("Silence notifications");
    expect(menu).toContain("Resume notifications");
    expect(index).toContain("muted={bot.notifyOnFinish === false}");
    expect(thread).toContain("muted={currentBot.notifyOnFinish === false}");
    expect(avatar).toContain('accessibilityLabel={t("Notifications silenced")}');
    expect(avatar).toContain('android="notifications-off"');
    expect(thread.match(/muted=\{/g)).toHaveLength(1);
  });
});
