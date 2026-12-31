// @vitest-environment jsdom

import type {
  ApprovalModelDefaults,
  ApprovalModelOption,
  ApprovalModelSettings,
  ModelDefaults,
  ThinkingDefaults,
  UpdateApprovalModelDefaultsInput,
  UpdateModelDefaultsInput,
} from "@rakazo/contracts";
import {
  defaultModelChoiceKey,
  MODEL_DIRECTORY_PROBE_TIMEOUT_MS,
  MODEL_INFERENCE_PROBE_TIMEOUT_MS,
  modelConnectionLabel,
} from "@rakazo/contracts";
import type { ModelPickerItem } from "@rakazo/core";
import { AiConsentBlocked, modelOptionKey, modelPickerRows } from "@rakazo/core";
import { setStringAsync } from "expo-clipboard";
import type { ReactNode } from "react";
import { act, useEffect, useLayoutEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { AccessibilityInfo } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Models from "../app/(settings)/models";
import SpaceSettings from "../app/(settings)/space-settings";
import RoutineDetail from "../app/routine";
import RoutineEditor from "../app/routine-edit";
import type { MenuPickerChoice } from "../components/menu-picker";
import { MenuPicker } from "../components/menu-picker";
import type * as ModelPickerModule from "../components/model-picker";
import { ModelPickerSheet } from "../components/model-picker";
import { resetI18nForTests } from "./i18n";
import { presentMessageActionSheet } from "./message-action-sheet";
import { useSpaceSettings } from "./space-settings";

const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  push: vi.fn(),
  back: vi.fn(),
  headers: false,
  alert: vi.fn(),
  approvalPicker: vi.fn<(onChange: (key: string) => void) => void>(),
  params: { botId: "bot-1", routineId: "routine-1" } as Record<string, string>,
  apiBase: "https://api.example.test",
  spaceGeneration: 0,
  sessionGeneration: 0,
  spaceId: "space-1" as string | null,
  focus: undefined as undefined | (() => (() => void) | undefined),
  blur: undefined as undefined | (() => void),
}));
vi.mock("./api", () => ({
  rpc: state.rpc,
  currentApiBase: () => state.apiBase,
  currentSpaceSelectionGeneration: () => state.spaceGeneration,
  selectedSpaceId: () => state.spaceId,
  captureApiRequestContext: async () => ({
    apiBase: state.apiBase,
    spaceId: state.spaceId,
    headers: state.spaceId ? { "x-rakazo-space-id": state.spaceId } : {},
    sessionGeneration: state.sessionGeneration,
  }),
}));
vi.mock("./session", () => ({ currentSessionGeneration: () => state.sessionGeneration }));
vi.mock("./mobile-scope", () => {
  const capture = () => ({
    apiBase: state.apiBase,
    apiGeneration: 0,
    sessionGeneration: state.sessionGeneration,
    spaceId: state.spaceId,
    spaceGeneration: state.spaceGeneration,
    selectionSeq: 0,
  });
  return {
    captureMobileScope: capture,
    isMobileScopeCurrent: (scope: Record<string, unknown>) =>
      Object.entries(capture()).every(([key, value]) => scope[key] === value),
    mobileScopeKey: () => JSON.stringify(capture()),
    subscribeMobileScope: () => () => {},
  };
});
vi.mock("expo-router", () => ({
  Stack: {
    Screen: ({
      options,
    }: {
      options?: { headerLeft?: () => ReactNode; headerRight?: () => ReactNode };
    }) =>
      state.headers ? (
        <>
          {options?.headerLeft?.()}
          {options?.headerRight?.()}
        </>
      ) : null,
  },
  useRouter: () => ({ back: state.back, push: state.push }),
  useLocalSearchParams: () => state.params,
  useFocusEffect: (effect: () => () => void) =>
    useEffect(() => {
      state.focus = effect;
      state.blur = effect();
      return state.blur;
    }, [effect]),
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => undefined) }));
vi.mock("@expo/ui/community/datetime-picker", () => ({
  default: ({
    mode,
    value,
    onValueChange,
  }: {
    mode: string;
    value: Date;
    onValueChange: (event: unknown, date: Date) => void;
  }) => (
    <button
      type="button"
      data-value={value.toISOString()}
      onClick={() =>
        onValueChange({}, new Date(value.getTime() + (mode === "time" ? 17 * 60_000 : 86_400_000)))
      }
    >
      {mode === "time" ? "Select time of day" : "Select first date"}
    </button>
  ),
}));
vi.mock("./message-action-sheet", () => ({ presentMessageActionSheet: vi.fn() }));
vi.mock("./native", () => ({
  native: {},
  useMobileTokens: () => ({}),
  useResolvedAppearance: () => "light",
  useThemedStyles: (factory: () => unknown) => factory(),
}));
vi.mock("./appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../components/memory-documents", () => ({ MemoryDocumentsRow: () => null }));
vi.mock("../components/glass-title", () => ({ glassHeaderOptions: () => ({}) }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
  SafeAreaView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../components/row-accessories", () => ({ Checkmark: () => null, Chevron: () => null }));
vi.mock("../components/settings-group", () => ({
  SettingsGroup: ({ children, label }: { children: ReactNode; label?: string }) => (
    <div>
      {label}
      {children}
    </div>
  ),
  SettingsRow: ({
    title,
    onPress,
    disabled,
  }: {
    title: string;
    onPress?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {title}
    </button>
  ),
  SettingsSwitch: () => null,
}));
vi.mock("../components/native-action-button", () => ({
  NativeActionButton: ({
    label,
    onPress,
    disabled,
    accessibilityLabel,
  }: {
    label: string;
    onPress: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) => (
    <button type="button" disabled={disabled} aria-label={accessibilityLabel} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../components/native-switch", () => ({
  NativeSwitch: ({
    accessibilityLabel,
    value,
    onValueChange,
  }: {
    accessibilityLabel: string;
    value: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <input
      type="checkbox"
      aria-label={accessibilityLabel}
      checked={value}
      onChange={(event) => onValueChange(event.target.checked)}
    />
  ),
}));
vi.mock("../components/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../components/model-picker", async (importOriginal) => {
  const actual = await importOriginal<typeof ModelPickerModule>();
  return {
    ...actual,
    ModelPicker: ({ models, ...rest }: React.ComponentProps<typeof actual.ModelPicker>) => (
      <MenuPicker
        {...rest}
        choices={modelPickerRows(models, rest.value, "", true).visible.map((item) => ({
          key: item.id,
          label: item.label,
        }))}
      />
    ),
  };
});
vi.mock("../components/menu-picker", () => ({
  MenuPicker: ({
    label,
    value,
    choices,
    onChange,
    displayValue,
    disabled,
  }: {
    label: string;
    value: string;
    choices: readonly MenuPickerChoice[];
    onChange: (key: string) => void;
    displayValue?: string;
    disabled?: boolean;
  }) => {
    if (label === "Approval model" && !disabled) state.approvalPicker(onChange);
    return (
      <select
        aria-label={label}
        disabled={disabled}
        data-display-value={displayValue}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {choices.map((choice) => (
          <option key={choice.key} value={choice.key}>
            {choice.label}
          </option>
        ))}
      </select>
    );
  },
}));
vi.mock("../components/bot-avatar", () => ({ BotAvatar: () => null }));
vi.mock("react-native", () => {
  const View = ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  );
  return {
    View,
    Modal: ({ children }: { children: ReactNode }) => <div role="dialog">{children}</div>,
    FlatList: ({
      data,
      renderItem,
      ListEmptyComponent,
      ListFooterComponent,
    }: {
      data: ModelPickerItem[];
      renderItem: (entry: { item: ModelPickerItem }) => ReactNode;
      ListEmptyComponent: ReactNode;
      ListFooterComponent: ReactNode;
    }) => (
      <div>
        {data.length
          ? data.map((item) => <div key={item.id}>{renderItem({ item })}</div>)
          : ListEmptyComponent}
        {ListFooterComponent}
      </div>
    ),
    Platform: { OS: "ios" },
    ScrollView: View,
    Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
    ActivityIndicator: () => <span data-testid="loading" />,
    StyleSheet: { create: (styles: unknown) => styles },
    AccessibilityInfo: { announceForAccessibility: vi.fn() },
    Keyboard: { dismiss: vi.fn() },
    Linking: { openURL: vi.fn() },
    Alert: { alert: state.alert },
    Pressable: ({
      children,
      onPress,
      disabled,
      accessibilityLabel,
      accessibilityState,
    }: {
      children?: ReactNode;
      onPress: () => void;
      disabled?: boolean;
      accessibilityLabel?: string;
      accessibilityState?: { selected?: boolean };
    }) => (
      <button
        type="button"
        disabled={disabled}
        aria-label={accessibilityLabel}
        aria-pressed={accessibilityState?.selected}
        onClick={onPress}
      >
        {children}
      </button>
    ),
    TextInput: ({
      accessibilityLabel,
      value,
      onChangeText,
      editable,
      secureTextEntry,
    }: {
      accessibilityLabel?: string;
      value: string;
      onChangeText: (value: string) => void;
      editable?: boolean;
      secureTextEntry?: boolean;
    }) => (
      <input
        type={secureTextEntry ? "password" : "text"}
        aria-label={accessibilityLabel}
        value={value}
        disabled={editable === false}
        onChange={(event) => onChangeText(event.target.value)}
      />
    ),
  };
});

const credential = {
  id: "connection-a",
  provider: "openai-compatible",
  label: "Server",
  hasKey: true,
  isDefault: true,
  modelId: "model-a",
  enabledModelIds: ["model-a", "model-b"],
  baseUrl: "https://models.example.test/v1",
  connectionRevision: 7,
  thinkingLevels: ["minimal", "low", "medium", "high", "xhigh", "max"],
};
const catalog = [
  {
    provider: "openai-compatible",
    providerName: "Model server",
    id: "custom",
    label: "Custom",
    billing: "",
    auth: "api-key",
    placeholder: true,
  },
];
let container: HTMLDivElement;
let root: Root;
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function button(label: string) {
  const found = [...container.querySelectorAll("button")].find(
    (entry) => entry.textContent === label || entry.getAttribute("aria-label") === label,
  );
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}
function backupAction(match = "") {
  const action = [
    ...container.querySelectorAll<HTMLButtonElement>('[role="dialog"] button[aria-pressed]'),
  ].find((item) => item.textContent?.includes(match));
  if (!action) throw new Error("Missing backup choice");
  return action;
}

function serverPicker() {
  const picker = container.querySelector<HTMLSelectElement>('select[aria-label="Model"]');
  if (!picker) throw new Error("Missing server model picker");
  return picker;
}

async function chooseServerModel(id: string) {
  const picker = serverPicker();
  expect([...picker.options].map((option) => option.value)).toContain(id);
  await act(async () => {
    picker.value = id;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function approvalPicker() {
  const picker = container.querySelector<HTMLSelectElement>('select[aria-label="Approval model"]');
  if (!picker) throw new Error("Missing approval model picker");
  return picker;
}
async function chooseApprovalModel(label: string) {
  const picker = approvalPicker();
  const option = [...picker.options].find((entry) => entry.text === label);
  if (!option) throw new Error(`Missing approval model choice: ${label}`);
  await act(async () => {
    picker.value = option.value;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
function baseUrl() {
  const field = container.querySelector<HTMLInputElement>(
    'input[aria-label="OpenAI-compatible server URL"]',
  );
  if (!field) throw new Error("Missing endpoint field");
  return field;
}
async function edit(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function refocus() {
  await act(async () => {
    state.blur?.();
    state.blur = state.focus?.();
    await Promise.resolve();
  });
}
function approvalDefaults(
  space: ApprovalModelSettings,
  overridesAccount = true,
): ApprovalModelDefaults {
  return {
    account: { value: { model: null, backups: [] }, revision: 0 },
    space: { ...space, overridesAccount },
    effective: {
      ...space,
      source: overridesAccount ? "space" : "system",
      missing: [],
      unsupportedThinking: [],
      version: "a".repeat(64),
    },
    choices: [],
    followingSpaces: [],
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetI18nForTests("en");
  state.push.mockReset();
  state.back.mockReset();
  state.headers = false;
  state.alert.mockReset();
  state.approvalPicker.mockReset();
  state.params = { botId: "bot-1", routineId: "routine-1" };
  state.apiBase = "https://api.example.test";
  state.spaceGeneration = 0;
  state.sessionGeneration = 0;
  state.spaceId = "space-1";
  state.focus = undefined;
  state.blur = undefined;
  state.rpc.mockReset().mockImplementation(async (procedure: string) => {
    if (procedure === "me")
      return {
        userId: "user-1",
        spaceId: "space-1",
        defaultProvider: "openai-compatible",
        defaultModel: "model-a",
      };
    if (procedure === "models/list") return catalog;
    if (procedure === "models/credentials") return [credential];
    if (procedure === "models/references") return { references: [] };
    if (procedure === "models/backups") return [];
    if (procedure === "models/imageModelSettings") return { choice: null, options: [] };
    if (procedure === "autoReview/modelDefaults")
      return approvalDefaults({ model: null, revision: 0 });
    if (procedure === "autoReview/modelOptions") return [];
    if (procedure === "routines/list")
      return [
        {
          id: "routine-1",
          botId: "bot-1",
          name: "Daily",
          prompt: "Review",
          crons: [],
          timezone: "UTC",
          active: true,
          modelProvider: "openai-compatible",
          modelId: "model-a",
          modelCredentialId: "connection-a",
          thinkingLevel: null,
        },
      ];
    if (procedure === "models/connect")
      throw Object.assign(new Error("Connection changed"), { code: "CONFLICT" });
    throw new Error(`Unexpected RPC ${procedure}`);
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  resetI18nForTests("en");
  vi.unstubAllGlobals();
});

it("binds an approval model save to the originating Space and ignores its late response", async () => {
  const normal = state.rpc.getMockImplementation()!;
  const oldSave = deferred<ApprovalModelSettings>();
  let secondSaved: ApprovalModelSettings;
  const first = {
    provider: credential.provider,
    modelId: "model-a",
    modelCredentialId: credential.id,
  };
  const second = { ...first, modelId: "model-b" };
  secondSaved = { model: second, revision: 3 };
  const connectionLabel = modelConnectionLabel(credential);
  const modelOption = (model: typeof first) => ({
    ...model,
    expectedConnectionRevision: 7,
    connectionLabel,
    modelLabel: model.modelId,
  });
  state.rpc.mockImplementation(async (procedure: string, input: unknown, options?: unknown) => {
    if (procedure === "me")
      return {
        ...(await normal(procedure, input, options)),
        spaceId: state.spaceId,
      };
    if (procedure === "autoReview/modelDefaults")
      return approvalDefaults(
        state.spaceId === "space-1" ? { model: null, revision: 3 } : secondSaved,
      );
    if (procedure === "autoReview/modelOptions")
      return state.spaceId === "space-1"
        ? [modelOption(first), modelOption(second)]
        : [modelOption(first)];
    if (procedure === "autoReview/setModel") {
      if (state.spaceId === "space-1") return oldSave.promise;
      secondSaved = { model: null, revision: 4 };
      return secondSaved;
    }
    return normal(procedure, input, options);
  });
  await act(async () => root.render(<Models />));
  const [pick] = state.approvalPicker.mock.lastCall!;
  const defaultKey = approvalPicker().options[0]!.value;
  await chooseApprovalModel(`model-a · ${connectionLabel}`);
  await act(async () => button("Save").click());
  expect(state.rpc).toHaveBeenCalledWith("autoReview/setModel", {
    model: { ...first, expectedConnectionRevision: 7 },
    expectedRevision: 3,
  });
  state.spaceId = "space-2";
  state.spaceGeneration += 1;
  await act(async () => root.render(<Models />));
  await act(async () => {
    oldSave.resolve({ model: first, revision: 4 });
    pick(defaultKey);
    state.approvalPicker.mock.lastCall![0](defaultKey);
  });
  expect(approvalPicker().dataset.displayValue).toBe("model-b · Unavailable");
  expect(approvalPicker().options[0]!.value).not.toBe(defaultKey);
  expect(state.rpc.mock.calls.filter(([name]) => name === "autoReview/setModel")).toHaveLength(1);
  // A native menu can choose its default action even if the saved item is absent.
  await act(async () => state.approvalPicker.mock.lastCall![0](approvalPicker().options[0]!.value));
  await act(async () => button("Save").click());
  expect(state.rpc).toHaveBeenCalledWith("autoReview/setModel", {
    model: null,
    expectedRevision: 3,
  });
  expect(approvalPicker().dataset.displayValue).toBe("Use default");
});

it.each(["before", "after"] as const)(
  "preserves the approval picker revision when a choice is made %s a background refresh",
  async (picked) => {
    const normal = state.rpc.getMockImplementation()!;
    const model = {
      provider: credential.provider,
      modelId: "model-a",
      modelCredentialId: credential.id,
    };
    const connectionLabel = modelConnectionLabel(credential);
    let revision = 1;
    state.rpc.mockImplementation(async (procedure: string, input: unknown, options?: unknown) => {
      if (procedure === "autoReview/modelDefaults")
        return approvalDefaults({
          model: revision > 1 ? { ...model, modelId: "another-model" } : null,
          revision,
        });
      if (procedure === "autoReview/modelOptions")
        return [
          {
            ...model,
            modelLabel: "Model A",
            connectionLabel,
            expectedConnectionRevision: 7,
          },
        ];
      if (procedure === "models/credentials") return [{ ...credential }];
      if (procedure === "autoReview/setModel")
        throw Object.assign(new Error("Model settings changed. Reload and try again."), {
          code: "CONFLICT",
        });
      return normal(procedure, input, options);
    });
    await act(async () => root.render(<Models />));
    const [pick] = state.approvalPicker.mock.lastCall!;
    const choice = approvalPicker().options[1]!.value;
    if (picked === "before") await act(async () => pick(choice));
    revision = 2;
    await refocus();
    expect(
      state.rpc.mock.calls.filter(([name]) => name === "autoReview/modelDefaults"),
    ).toHaveLength(2);
    if (picked === "after") await act(async () => pick(choice));
    await act(async () => button("Save").click());
    expect(state.rpc).toHaveBeenCalledWith("autoReview/setModel", {
      model: { ...model, expectedConnectionRevision: 7 },
      expectedRevision: 1,
    });
    expect(container.textContent).toContain("Settings changed elsewhere.");
    expect(container.textContent).toContain("Saved value · another-model");
    expect(approvalPicker().dataset.displayValue).toBe(`Model A · ${connectionLabel}`);
  },
);

it.each(["settings", "connection"] as const)(
  "ignores native events delivered to new props after the %s revision changes",
  async (changed) => {
    const normal = state.rpc.getMockImplementation()!;
    const model = {
      provider: credential.provider,
      modelId: "model-a",
      modelCredentialId: credential.id,
    };
    let settingsRevision = 1;
    let connectionRevision = 7;
    state.rpc.mockImplementation(async (procedure: string, input: unknown, request?: unknown) => {
      if (procedure === "autoReview/modelDefaults")
        return approvalDefaults({ model: null, revision: settingsRevision });
      if (procedure === "autoReview/modelOptions")
        return [
          {
            ...model,
            modelLabel: "Model A",
            connectionLabel: "Test connection",
            expectedConnectionRevision: connectionRevision,
          },
        ];
      if (procedure === "models/credentials") return [{ ...credential, connectionRevision }];
      if (procedure === "autoReview/setModel") return { model, revision: settingsRevision + 1 };
      return normal(procedure, input, request);
    });
    await act(async () => root.render(<Models />));
    const staleKey = approvalPicker().options[1]!.value;
    if (changed === "settings") settingsRevision++;
    else connectionRevision++;
    await refocus();
    expect(approvalPicker().options[1]!.value).not.toBe(staleKey);
    await act(async () => state.approvalPicker.mock.lastCall![0](staleKey));
    expect(approvalPicker().dataset.displayValue).toBe("Use default");
    expect(container.querySelector('button[aria-label="Save"]')).toBeNull();
    await chooseApprovalModel("Model A · Test connection");
    await act(async () => button("Save").click());
    expect(state.rpc).toHaveBeenCalledWith("autoReview/setModel", {
      model: { ...model, expectedConnectionRevision: connectionRevision },
      expectedRevision: settingsRevision,
    });
  },
);

it("refreshes the approval options again when connections change during a pending read", async () => {
  const normal = state.rpc.getMockImplementation()!;
  const firstRead = deferred<ApprovalModelOption[]>();
  const model = {
    provider: credential.provider,
    modelId: "model-b",
    modelCredentialId: credential.id,
    modelLabel: "New model",
    connectionLabel: "Server · https://replacement.example.test/v1",
    expectedConnectionRevision: 9,
  };
  let reads = 0;
  let connectionRevision = 7;
  state.rpc.mockImplementation(async (procedure: string, input: unknown, options?: unknown) => {
    if (procedure === "models/credentials") return [{ ...credential, connectionRevision }];
    if (procedure === "autoReview/modelOptions") return ++reads === 1 ? firstRead.promise : [model];
    return normal(procedure, input, options);
  });
  await act(async () => root.render(<Models />));
  expect(reads).toBe(1);
  connectionRevision = 8;
  await refocus();
  expect(reads).toBe(1);
  await act(async () => firstRead.resolve([]));
  expect(reads).toBe(2);
  await chooseApprovalModel(`New model · ${model.connectionLabel}`);
  await act(async () => button("Save").click());
  expect(state.rpc).toHaveBeenCalledWith("autoReview/setModel", {
    model: {
      provider: model.provider,
      modelId: model.modelId,
      modelCredentialId: model.modelCredentialId,
      expectedConnectionRevision: 9,
    },
    expectedRevision: 0,
  });
});

it("reaches the end of a large approval model catalogue from one native menu", async () => {
  const normal = state.rpc.getMockImplementation()!;
  const options: ApprovalModelOption[] = Array.from({ length: 120 }, (_, index) => ({
    provider: credential.provider,
    modelId: `model-${index + 1}`,
    modelCredentialId: credential.id,
    modelLabel: `Model ${index + 1}`,
    connectionLabel: "Test connection",
    expectedConnectionRevision: 7,
  }));
  let saved: ApprovalModelSettings = { model: null, revision: 0 };
  state.rpc.mockImplementation(async (procedure: string, input: unknown, request?: unknown) => {
    if (procedure === "autoReview/modelOptions") return options;
    if (procedure === "autoReview/modelDefaults") return approvalDefaults(saved);
    if (procedure === "autoReview/setModel") {
      saved = { model: options.at(-1)!, revision: 1 };
      return saved;
    }
    return normal(procedure, input, request);
  });
  await act(async () => root.render(<Models />));
  expect(approvalPicker().options).toHaveLength(121);
  await chooseApprovalModel("Model 120 · Test connection");
  await act(async () => button("Save").click());
  expect(state.rpc).toHaveBeenCalledWith("autoReview/setModel", {
    model: {
      provider: credential.provider,
      modelId: "model-120",
      modelCredentialId: credential.id,
      expectedConnectionRevision: 7,
    },
    expectedRevision: 0,
  });
  expect(approvalPicker().dataset.displayValue).toBe("Model 120 · Test connection");
});

it("edits ordered approval backups without rewriting the primary model", async () => {
  const normal = state.rpc.getMockImplementation()!;
  const primary = {
    provider: credential.provider,
    modelId: "primary",
    modelCredentialId: credential.id,
  };
  const first = { ...primary, modelId: "first" };
  const second = { ...primary, modelId: "second" };
  const options = [primary, first, second].map((model) => ({
    ...model,
    expectedConnectionRevision: 7,
    modelLabel: model.modelId,
    connectionLabel: "Test connection",
    ...(model.modelId === second.modelId ? { thinkingLevels: ["high" as const] } : {}),
  }));
  state.rpc.mockImplementation(async (path: string, input: unknown, optionsContext?: unknown) => {
    if (path === "autoReview/modelDefaults")
      return approvalDefaults({
        model: primary,
        backups: [{ ...first, thinkingLevel: "high" }],
        revision: 5,
      });
    if (path === "autoReview/modelOptions") return options;
    if (path === "autoReview/setModel")
      return {
        model: primary,
        backups: [{ ...second, thinkingLevel: "high" }, first],
        revision: 6,
      };
    return normal(path, input, optionsContext);
  });
  await act(async () => root.render(<Models />));
  const picker = container.querySelector<HTMLSelectElement>(
    'select[aria-label="Approval model backups"]',
  )!;
  expect([...picker.options].map((entry) => entry.text)).toEqual(["second · Test connection"]);
  await act(async () => {
    picker.value = picker.options[0]!.value;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const thinking = [
    ...container.querySelectorAll<HTMLSelectElement>('select[aria-label="Thinking"]'),
  ].find((menu) => [...menu.options].some((entry) => entry.text === "High"))!;
  expect([...thinking.options].map((item) => item.text)).toEqual(["Model default", "High"]);
  await act(async () => {
    thinking.value = thinking.options[1]!.value;
    thinking.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => button("Move second · Test connection up").click());
  const referenceReads = state.rpc.mock.calls.filter(
    ([path]) => path === "models/references",
  ).length;
  await act(async () => button("Save").click());
  expect(state.rpc).toHaveBeenCalledWith("autoReview/setModel", {
    backups: [
      { ...second, expectedConnectionRevision: 7, thinkingLevel: "high" },
      { ...first, expectedConnectionRevision: 7 },
    ],
    expectedRevision: 5,
  });
  expect(approvalPicker().dataset.displayValue).toBe("primary · Test connection");
  expect(state.rpc.mock.calls.filter(([path]) => path === "models/references")).toHaveLength(
    referenceReads + 1,
  );
});

it("confirms account approval preferences with the current source and rejects a stale confirmation", async () => {
  const normal = state.rpc.getMockImplementation()!;
  const model = { provider: credential.provider, modelId: "fixture-review" };
  const concurrent = { ...model, modelId: "other-review" };
  let snapshot: ApprovalModelDefaults = {
    ...approvalDefaults({ model: null, revision: 4 }, false),
    choices: [{ ...model, thinkingLevels: ["low"] }],
    followingSpaces: [{ id: "space-1", name: "Project Space" }],
  };
  state.rpc.mockImplementation(
    async (procedure: string, input: UpdateApprovalModelDefaultsInput, options?: unknown) => {
      if (procedure === "me")
        return { ...(await normal(procedure, input, options)), spaceId: state.spaceId };
      if (procedure === "autoReview/modelDefaults") return snapshot;
      if (procedure === "autoReview/modelOptions")
        return [
          {
            ...model,
            modelLabel: "Review model",
            connectionLabel: "Project connection",
            expectedConnectionRevision: 7,
            modelCredentialId: credential.id,
            availableInSpace: true,
          },
        ];
      if (procedure === "autoReview/updateModelDefaults" && input.scope === "account") {
        const conflict = input.expectedRevision === 0;
        snapshot = {
          ...snapshot,
          account: {
            value: conflict ? { model: concurrent, backups: [] } : input.value,
            revision: input.expectedRevision + 1,
          },
          effective: {
            ...snapshot.effective,
            source: "account",
            model: { ...(conflict ? concurrent : model), modelCredentialId: credential.id },
          },
        };
        return { status: conflict ? "conflict" : "updated", settings: snapshot };
      }
      return normal(procedure, input, options);
    },
  );
  async function confirmDraft() {
    const picker = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Approval model scope"]',
    )!;
    const account = [...picker.options].find((entry) => entry.text === "My default")!;
    await act(async () => {
      picker.value = account.value;
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await chooseApprovalModel("Review model · openai-compatible");
    await act(async () => button("Save").click());
    const [title, copy, actions] = state.alert.mock.calls.at(-1)!;
    expect(title).toBe("Change my default approval models?");
    expect(copy).toContain("Project Space");
    return actions[1].onPress as () => void;
  }
  await act(async () => root.render(<Models />));
  const stale = await confirmDraft();
  state.spaceId = "space-2";
  state.spaceGeneration++;
  await act(async () => root.render(<Models />));
  await act(async () => stale());
  expect(state.rpc.mock.calls.some(([name]) => name === "autoReview/updateModelDefaults")).toBe(
    false,
  );
  const confirm = await confirmDraft();
  await act(async () => confirm());
  expect(state.rpc).toHaveBeenCalledWith("autoReview/updateModelDefaults", {
    scope: "account",
    value: { model, backups: [] },
    expectedRevision: 0,
    followingSpaceIds: ["space-1"],
    clientNonce: expect.any(String),
  });
  expect(container.textContent).toContain("Settings changed elsewhere.");
  expect(container.textContent).toContain("Saved value · other-review");
  expect(approvalPicker().dataset.displayValue).toBe("Review model · openai-compatible");
  await act(async () => button("Reload").click());
  await act(async () => button("Save").click());
  const [, copy, actions] = state.alert.mock.calls.at(-1)!;
  expect(copy).toContain("other-review");
  await act(async () => actions[1].onPress());
  expect(state.rpc).toHaveBeenCalledWith("autoReview/updateModelDefaults", {
    scope: "account",
    value: { model, backups: [] },
    expectedRevision: 1,
    followingSpaceIds: ["space-1"],
    clientNonce: expect.any(String),
  });
  expect(container.textContent).toContain("Approval model source · My default");
});

it("names unavailable backup models before an Expo Space override omits them", async () => {
  const normal = state.rpc.getMockImplementation()!;
  const first = { provider: credential.provider, modelId: "ready-review" };
  const missing = { ...first, modelId: "missing-review" };
  const bound = { ...first, modelCredentialId: credential.id };
  const base = approvalDefaults({ model: null, revision: 3 }, false);
  let snapshot: ApprovalModelDefaults = {
    ...base,
    account: { value: { model: first, backups: [missing] }, revision: 5 },
    effective: {
      ...base.effective,
      model: bound,
      source: "account",
      missing: [{ choice: missing, reason: "missing", position: 1 }],
    },
  };
  state.rpc.mockImplementation(async (procedure: string, input: unknown, options?: unknown) => {
    if (procedure === "autoReview/modelDefaults") return snapshot;
    if (procedure === "autoReview/modelOptions")
      return [
        {
          ...bound,
          modelLabel: "Ready review",
          connectionLabel: "Local reviewer",
          availableInSpace: true,
          expectedConnectionRevision: 7,
        },
      ];
    if (procedure === "autoReview/replaceInheritedModels") {
      const space = { model: bound, revision: 4 };
      snapshot = { ...snapshot, ...approvalDefaults(space), account: snapshot.account };
      return space;
    }
    return normal(procedure, input, options);
  });
  await act(async () => root.render(<Models />));
  await act(async () => button("Override in this Space").click());
  await act(async () => button("Save").click());
  const [title, copy, actions] = state.alert.mock.calls.at(-1)!;
  expect(title).toBe("Save without unavailable backups?");
  expect(copy).toContain("missing-review");
  expect(state.rpc.mock.calls.some(([name]) => name === "autoReview/replaceInheritedModels")).toBe(
    false,
  );
  await act(async () => actions[1].onPress());
  expect(state.rpc).toHaveBeenCalledWith("autoReview/replaceInheritedModels", {
    model: { ...bound, expectedConnectionRevision: 7 },
    backups: [],
    expectedRevision: 3,
    overrideBaseline: { accountRevision: 5, effectiveVersion: base.effective.version },
  });
  expect(state.rpc.mock.calls.some(([name]) => name === "autoReview/setModel")).toBe(false);
  expect(container.textContent).toContain("Approval model source · This Space");
});

it("sorts account menu choices across providers while retaining undated custom models", async () => {
  const normal = state.rpc.getMockImplementation()!;
  const choices = [
    { provider: "openai-compatible", modelId: "model-a" },
    { provider: "openai", modelId: "earlier" },
    { provider: "anthropic", modelId: "later" },
  ];
  state.rpc.mockImplementation(async (procedure: string) => {
    if (procedure === "me") return { ...(await normal(procedure)), defaultModelUnavailable: null };
    if (procedure === "models/list")
      return [
        ...catalog,
        { provider: "openai", id: "earlier", label: "Earlier", releaseDate: "2025-01-01" },
        { provider: "anthropic", id: "later", label: "Later", releaseDate: "2026-01-01" },
      ];
    if (procedure === "models/defaults")
      return {
        account: { value: null, revision: 0 },
        space: { value: false, revision: 0 },
        effective: { choice: null, source: "system", unavailable: null },
        choices,
        followingSpaces: [],
      };
    return normal(procedure);
  });
  await act(async () => root.render(<Models />));
  const menu = container.querySelector<HTMLSelectElement>('select[aria-label="My default model"]')!;
  expect([...menu.options].map((option) => option.value)).toEqual([
    "",
    ...choices.reverse().map(defaultModelChoiceKey),
  ]);
});

it("discards an old account model confirmation and saves only through the current Space", async () => {
  const choice = { provider: "openai-compatible", modelId: "model-a" };
  const snapshot: ModelDefaults = {
    account: { value: null, revision: 0 },
    space: { value: false, revision: 0 },
    effective: { choice, source: "space", unavailable: null },
    choices: [choice],
    followingSpaces: [{ id: "space-settings", name: "Settings Space" }],
  };
  const normal = state.rpc.getMockImplementation()!;
  let remoteRevision = credential.connectionRevision;
  state.rpc.mockImplementation(
    (
      procedure: string,
      input: UpdateModelDefaultsInput,
      options?: { requestContext?: { headers: Record<string, string> } },
    ) => {
      if (procedure === "me")
        return Promise.resolve({
          userId: "user-1",
          spaceId: options?.requestContext?.headers["x-rakazo-space-id"] ?? state.spaceId,
          defaultProvider: choice.provider,
          defaultModel: choice.modelId,
          defaultModelCredentialId: credential.id,
          defaultModelUnavailable: null,
        });
      if (procedure === "models/credentials")
        return Promise.resolve([{ ...credential, connectionRevision: remoteRevision }]);
      if (procedure === "models/defaults") return Promise.resolve(snapshot);
      if (procedure === "models/updateDefaults")
        return Promise.resolve({
          status: "updated",
          settings: {
            ...snapshot,
            account: { revision: 1, value: choice },
            effective: { ...snapshot.effective, source: "account" },
          },
        });
      return normal(procedure, input, options);
    },
  );
  const render = () => act(async () => root.render(<Models />));
  async function choose() {
    const control = container.querySelector<HTMLSelectElement>(
      'select[aria-label="My default model"]',
    );
    if (!control) throw new Error("Model default picker is missing");
    await act(async () => {
      control.value = defaultModelChoiceKey(choice);
      control.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const [title, message, actions] = state.alert.mock.calls.at(-1)!;
    expect(title).toBe("Change my default model?");
    expect(message).toContain("Settings Space");
    return actions[1].onPress as () => void;
  }
  const writes = () => state.rpc.mock.calls.filter(([name]) => name === "models/updateDefaults");
  state.params.spaceId = "space-settings";
  await render();
  const oldConfirm = await choose();
  state.params.spaceId = "space-other";
  await render();
  state.params.spaceId = "space-settings";
  await render();
  await act(async () => oldConfirm());
  expect(writes()).toHaveLength(0);
  await edit(baseUrl(), "https://draft.example.test/v1");
  remoteRevision = credential.connectionRevision + 1;
  const confirm = await choose();
  await act(async () => {
    confirm();
    confirm();
  });
  expect(writes()).toHaveLength(1);
  expect(writes()[0]?.[1]).toMatchObject({
    scope: "account",
    value: choice,
    expectedRevision: 0,
    followingSpaceIds: ["space-settings"],
  });
  expect(writes()[0]?.[2].requestContext.headers["x-rakazo-space-id"]).toBe("space-settings");
  expect(container.textContent).toContain("My default");
  expect(baseUrl().value).toBe("https://draft.example.test/v1");
  await act(async () => button("Save").click());
  expect(state.rpc.mock.calls.find(([name]) => name === "models/connect")?.[1]).toMatchObject({
    baseUrl: "https://draft.example.test/v1",
    expectedRevision: credential.connectionRevision,
  });
});

it("ignores an earlier Space's thinking confirmation and writes only the current target", async () => {
  const model = { provider: "openai-compatible", modelId: "model-a" };
  const snapshot: ThinkingDefaults = {
    account: { value: null, revision: 0 },
    space: { value: null, revision: 0 },
    effective: { level: null, source: "system", unsupported: false },
    binding: {
      model,
      credentialId: credential.id,
      connectionRevision: credential.connectionRevision,
      modelAccountRevision: 0,
      modelSpaceRevision: 0,
    },
    levels: ["low", "high"],
    followsAccount: true,
    followingSpaces: [{ id: "space-settings", name: "Settings Space" }],
  };
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation(
    (
      procedure: string,
      input: unknown,
      options?: {
        requestContext?: { headers: Record<string, string> };
      },
    ) => {
      if (procedure === "me")
        return Promise.resolve({
          userId: "user-1",
          spaceId: options?.requestContext?.headers["x-rakazo-space-id"] ?? state.spaceId,
          defaultProvider: model.provider,
          defaultModel: model.modelId,
          defaultModelCredentialId: credential.id,
          thinkingDefaultsAvailable: true,
        });
      if (procedure === "models/thinkingDefaults") return Promise.resolve(snapshot);
      if (procedure === "models/updateThinkingDefaults")
        return Promise.resolve({
          status: "updated",
          settings: {
            ...snapshot,
            account: { value: { model, level: "high" }, revision: 1 },
            effective: { level: "high", source: "account", unsupported: false },
          },
        });
      return normal(procedure, input, options);
    },
  );
  const render = () => act(async () => root.render(<Models />));
  async function choose() {
    const control = container.querySelector<HTMLSelectElement>(
      'select[aria-label="My default thinking"]',
    );
    if (!control) throw new Error("Thinking default picker is missing");
    await act(async () => {
      control.value = "high";
      control.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const [title, message, actions] = state.alert.mock.calls.at(-1)!;
    expect(title).toBe("Change my default thinking?");
    expect(message).toContain("Settings Space");
    return actions[1].onPress as () => void;
  }
  const writes = () =>
    state.rpc.mock.calls.filter(([name]) => name === "models/updateThinkingDefaults");
  state.params.spaceId = "space-settings";
  await render();
  const local = container.querySelector<HTMLSelectElement>(
    'select[aria-label="Thinking in this Space"]',
  );
  expect(local?.value).toBe("inherit");
  await act(async () => local?.dispatchEvent(new Event("change", { bubbles: true })));
  expect(writes()).toHaveLength(0);
  const earlier = await choose();
  state.params.spaceId = "space-other";
  await render();
  state.params.spaceId = "space-settings";
  await render();
  await act(async () => earlier());
  expect(writes()).toHaveLength(0);
  const active = await choose();
  await act(async () => {
    active();
    active();
  });
  expect(writes()).toHaveLength(1);
  expect(writes()[0]?.[1]).toMatchObject({
    scope: "account",
    level: "high",
    expectedRevision: 0,
    followingSpaceIds: ["space-settings"],
  });
  expect(writes()[0]?.[2].requestContext.headers["x-rakazo-space-id"]).toBe("space-settings");
  expect(container.textContent).toContain("My default");
});

it("ignores a late directory result after choosing another saved connection", async () => {
  const normal = state.rpc.getMockImplementation()!;
  const probe = deferred<{ models: string[] }>();
  const other = {
    ...credential,
    id: "connection-b",
    label: "Other",
    isDefault: false,
    baseUrl: "https://other.example.test/v1",
    modelId: "other-model",
    enabledModelIds: ["other-model"],
  };
  state.rpc.mockImplementation(async (name, input) => {
    if (name === "models/credentials") return [credential, other];
    if (name === "models/probeOpenAiCompatible") return probe.promise;
    return normal(name, input);
  });
  await act(async () => root.render(<Models />));
  await act(async () => button("Find models").click());
  expect(
    state.rpc.mock.calls.filter(([name]) => name === "models/probeOpenAiCompatible"),
  ).toHaveLength(1);
  const picker = container.querySelector<HTMLSelectElement>('select[aria-label="Connection"]')!;
  await act(async () => {
    picker.value = other.id;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => probe.resolve({ models: ["obsolete-model"] }));
  expect(picker.value).toBe(other.id);
  expect(baseUrl().value).toBe(other.baseUrl);
  expect(container.textContent).not.toContain("obsolete-model");
  expect(serverPicker().value).toBe("other-model");
});

it("reopens saved connection fields after a failed save and reads back only committed backup choices", async () => {
  const normal = state.rpc.getMockImplementation()!;
  const first = {
    provider: credential.provider,
    modelCredentialId: credential.id,
    modelId: "model-a",
    expectedRevision: 7,
  };
  let saved = [first];
  state.rpc.mockImplementation(async (name, input) => {
    if (name === "models/backups") return saved.map((entry) => ({ ...entry }));
    if (name === "models/setBackups") {
      saved = input.map((entry: typeof first) => ({ ...entry }));
      return saved;
    }
    return normal(name, input);
  });
  async function reopen() {
    await act(async () => root.render(null));
    await act(async () => root.render(<Models />));
  }
  async function addBackup() {
    await act(async () => button("Add connected model").click());
    await act(async () => backupAction(" · model-b").click());
  }
  await act(async () => root.render(<Models />));
  await edit(baseUrl(), "https://draft.example.test/v1");
  await act(async () => button("Save").click());
  expect(container.textContent).toContain("Connection changed");
  expect(baseUrl().value).toBe("https://draft.example.test/v1");
  await addBackup();
  await reopen();
  expect(baseUrl().value).toBe(credential.baseUrl);
  expect(container.textContent).not.toContain("Connection changed");
  expect(container.textContent).not.toContain("2. Server");
  expect(button("Save backups").disabled).toBe(true);
  expect(state.rpc.mock.calls.some(([name]) => name === "models/setBackups")).toBe(false);
  await addBackup();
  await act(async () => button("Save backups").click());
  expect(container.textContent).toContain("Backup models saved.");
  expect(saved).toEqual([first, { ...first, modelId: "model-b" }]);
  await reopen();
  expect(container.textContent).toContain("2. Server · https://models.example.test/v1 · model-b");
  expect(button("Save backups").disabled).toBe(true);
});

it("finishes backup loading after refocus metadata arrives behind an endpoint draft edit", async () => {
  await act(async () => {
    root.render(<Models />);
  });
  expect(button("Add connected model").disabled).toBe(false);
  const gate = deferred<Array<typeof credential>>();
  state.rpc
    .mockImplementationOnce(async () => ({
      userId: "user-1",
      spaceId: "space-1",
      defaultProvider: "openai-compatible",
      defaultModel: "model-a",
    }))
    .mockImplementationOnce(async () => catalog)
    .mockImplementationOnce(() => gate.promise)
    .mockImplementationOnce(async () => ({ references: [] }));
  await refocus();
  await edit(baseUrl(), "https://draft.example.test/v1");
  await act(async () => {
    gate.resolve([{ ...credential, connectionRevision: 9 }]);
    await gate.promise;
  });
  expect(baseUrl().value).toBe("https://draft.example.test/v1");
  expect(button("Add connected model").disabled).toBe(false);
  expect(state.rpc.mock.calls.filter(([procedure]) => procedure === "models/backups")).toHaveLength(
    2,
  );
  await act(async () => {
    button("Save").click();
  });
  expect(
    state.rpc.mock.calls.find(([procedure]) => procedure === "models/connect")?.[1],
  ).toMatchObject({
    baseUrl: "https://draft.example.test/v1",
    credentialId: "connection-a",
    expectedRevision: 7,
  });
});

it("keeps a reordered backup draft usable after its connection is saved", async () => {
  const normal = state.rpc.getMockImplementation()!;
  let revision = 7;
  state.rpc.mockImplementation(async (procedure: string, input: unknown) => {
    if (procedure === "models/credentials")
      return [
        { ...credential, connectionRevision: revision },
        {
          ...credential,
          id: "connection-b",
          label: "Other",
          isDefault: false,
          connectionRevision: revision === 7 ? 3 : 11,
        },
      ];
    if (procedure === "models/backups")
      return [
        { provider: "openai-compatible", modelId: "model-a", modelCredentialId: "connection-a" },
        { provider: "openai-compatible", modelId: "model-b", modelCredentialId: "connection-a" },
        { provider: "openai-compatible", modelId: "model-a", modelCredentialId: "connection-b" },
      ];
    if (procedure === "models/connect") {
      revision = 9;
      return { ...credential, connectionRevision: revision };
    }
    if (procedure === "models/setBackups") return input;
    return normal(procedure, input);
  });
  await act(async () => root.render(<Models />));
  await act(async () =>
    button("Move Server · https://models.example.test/v1 · model-a down").click(),
  );
  await act(async () => button("Save").click());
  expect(state.rpc.mock.calls.filter(([name]) => name === "models/backups")).toHaveLength(1);
  await act(async () => button("Save backups").click());
  expect(state.rpc.mock.calls.find(([name]) => name === "models/setBackups")?.[1]).toEqual([
    {
      provider: "openai-compatible",
      modelId: "model-b",
      modelCredentialId: "connection-a",
      expectedRevision: 9,
    },
    {
      provider: "openai-compatible",
      modelId: "model-a",
      modelCredentialId: "connection-a",
      expectedRevision: 9,
    },
    {
      provider: "openai-compatible",
      modelId: "model-a",
      modelCredentialId: "connection-b",
      expectedRevision: 3,
    },
  ]);
});

it("uses its acknowledged connection revision when an earlier backup load finishes later", async () => {
  const normal = state.rpc.getMockImplementation()!;
  const backupLoad = deferred<unknown[]>();
  let loads = 0;
  let revision = 7;
  state.rpc.mockImplementation(async (procedure: string, input: unknown) => {
    if (procedure === "models/credentials")
      return [{ ...credential, connectionRevision: revision }];
    if (procedure === "models/backups") return ++loads === 1 ? [] : backupLoad.promise;
    if (procedure === "models/connect") {
      revision = 9;
      return { ...credential, connectionRevision: revision };
    }
    if (procedure === "models/setBackups") return input;
    return normal(procedure, input);
  });
  await act(async () => root.render(<Models />));
  await refocus();
  await act(async () => button("Save").click());
  await act(async () =>
    backupLoad.resolve([
      { provider: "openai-compatible", modelId: "model-a", modelCredentialId: "connection-a" },
      { provider: "openai-compatible", modelId: "model-b", modelCredentialId: "connection-a" },
    ]),
  );
  await act(async () =>
    button("Move Server · https://models.example.test/v1 · model-a down").click(),
  );
  await act(async () => button("Save backups").click());
  expect(state.rpc.mock.calls.find(([name]) => name === "models/setBackups")?.[1]).toEqual([
    {
      provider: "openai-compatible",
      modelId: "model-b",
      modelCredentialId: "connection-a",
      expectedRevision: 9,
    },
    {
      provider: "openai-compatible",
      modelId: "model-a",
      modelCredentialId: "connection-a",
      expectedRevision: 9,
    },
  ]);
});

it("updates an open backup picker only from its own connection save receipt", async () => {
  const normal = state.rpc.getMockImplementation()!;
  const saving = deferred<typeof credential>();
  let revision = 7;
  state.rpc.mockImplementation(async (procedure: string, input: unknown) => {
    if (procedure === "models/credentials")
      return [{ ...credential, connectionRevision: revision }];
    if (procedure === "models/connect") return saving.promise;
    if (procedure === "models/setBackups") return input;
    return normal(procedure, input);
  });
  await act(async () => root.render(<Models />));
  await act(async () => button("Save").click());
  await act(async () => button("Add connected model").click());
  const choice = backupAction(" · model-b");
  revision = 9;
  await act(async () => saving.resolve({ ...credential, connectionRevision: revision }));
  await act(async () => choice.click());
  await act(async () => button("Save backups").click());
  expect(state.rpc.mock.calls.find(([name]) => name === "models/setBackups")?.[1]).toEqual([
    {
      provider: "openai-compatible",
      modelId: "model-b",
      modelCredentialId: "connection-a",
      expectedRevision: 9,
    },
  ]);
});

it.each(["space", "session", "api"] as const)(
  "ignores a captured backup picker after its %s owner changes",
  async (owner) => {
    await act(async () => root.render(<Models />));
    await act(async () => button("Add connected model").click());
    const choice = backupAction();
    if (owner === "space") state.spaceGeneration += 2;
    else if (owner === "session") state.sessionGeneration += 2;
    else state.apiBase = "https://replacement.example.test";
    await act(async () => choice.click());
    expect(button("Save backups").disabled).toBe(true);
    expect(container.textContent).not.toContain("1. Server");
  },
);

it("shows a historical Routine without loading model credentials or exposing writes", async () => {
  state.params.readOnly = "1";
  state.params.origin = "profile";
  await act(async () => root.render(<RoutineDetail />));
  expect(container.textContent).toContain("Review");
  expect(container.textContent).not.toContain("Open conversation");
  expect(container.textContent).not.toContain("Pause");
  expect(container.querySelector('select[aria-label="Model"]')).toBeNull();
  expect(
    state.rpc.mock.calls.some(
      ([procedure]) =>
        procedure === "models/list" ||
        procedure === "models/credentials" ||
        procedure === "routines/update",
    ),
  ).toBe(false);
});

const completedRoutineHistory = {
  runs: [{ id: "run", status: "completed", createdAt: 0, messageId: "message" }],
};

it.each(["update", "history"])(
  "dismisses private routine content when %s loses access and ignores late responses",
  async (source) => {
    state.params.memberGrant = "current-grant";
    const normal = state.rpc.getMockImplementation()!;
    const routine = (await normal("routines/list"))[0];
    const saving = deferred<unknown>();
    let rejected = false;
    state.rpc.mockImplementation(async (procedure: string, input: Record<string, unknown>) => {
      if (procedure === "routines/update") return saving.promise;
      if (procedure === "routines/history") {
        if (rejected) throw Object.assign(new Error("Not found"), { status: 404 });
        return completedRoutineHistory;
      }
      return normal(procedure, input);
    });
    await act(async () => root.render(<RoutineDetail />));
    expect(container.textContent).toContain("Review");
    expect(button("View chat")).toBeTruthy();
    await act(async () => button("Pause").click());
    expect(routineRequests("routines/update")[0]?.[1]).toMatchObject({
      memberGrant: "current-grant",
    });
    if (source === "history") {
      rejected = true;
      await act(async () => button("Run history").click());
      await act(async () => button("Refresh").click());
      expect(container.textContent).not.toContain("Review");
      await act(async () => saving.resolve({ ...routine, prompt: "Late reply" }));
    } else {
      await act(async () => saving.reject(Object.assign(new Error("Forbidden"), { status: 403 })));
    }
    expect(container.textContent).not.toMatch(/Review|View chat|Late reply|Run history|Pause/);
  },
);

it.each([
  ["Run now", "routines/testRun"],
  ["Delete routine", "routines/remove"],
])(
  "keeps a private routine retryable on 503 but clears it on 404 from %s",
  async (action, route) => {
    state.params.memberGrant = "current-grant";
    const normal = state.rpc.getMockImplementation()!;
    state.rpc.mockImplementation(async (procedure: string, input: unknown) => {
      if (procedure === "routines/history") return completedRoutineHistory;
      if (procedure === route) {
        const status = routineRequests(route).length === 1 ? 503 : 404;
        throw Object.assign(new Error("Unavailable"), { status });
      }
      return normal(procedure, input);
    });
    await act(async () => root.render(<RoutineDetail />));
    const confirm = async () => {
      await act(async () => button(action).click());
      await act(async () => state.alert.mock.lastCall?.[2][1].onPress());
    };
    await confirm();
    expect(container.textContent).toContain("Review");
    expect(button("View chat")).toBeTruthy();
    await confirm();
    expect(routineRequests(route).map(([, input]) => input.memberGrant)).toEqual([
      "current-grant",
      "current-grant",
    ]);
    expect(container.textContent).not.toMatch(
      /Review|View chat|Run history|Pause|Run now|Delete routine/,
    );
  },
);

function routineRequests(name: string) {
  return state.rpc.mock.calls.filter(([procedure]) => procedure === name);
}

async function openRoutineEditor(
  editing = false,
  bot: Record<string, unknown> = {},
  offerMessageId?: string,
  skillId?: string,
  memberGrant?: string,
) {
  const normal = state.rpc.getMockImplementation()!;
  state.params = {
    botId: "bot-1",
    spaceId: "space-1",
    ...(editing ? { routineId: "routine-1" } : {}),
    ...(offerMessageId ? { offerMessageId } : {}),
    ...(skillId ? { skillId } : {}),
    ...(memberGrant ? { memberGrant } : {}),
  };
  state.headers = true;
  state.rpc.mockImplementation(async (procedure: string, input: Record<string, unknown>) => {
    if (procedure === "bots/get")
      return { id: "bot-1", name: "Chief", spaceId: "space-1", webhookConfigured: false, ...bot };
    if (procedure === "me") return { spaceId: "space-1", timezone: "Asia/Taipei" };
    if (procedure === "skills/get")
      return {
        id: "lesson",
        botId: "bot-1",
        status: "saved",
        name: "Sort notes",
        playbook: {
          whenToUse: "Daily",
          inputs: [],
          steps: ["Sort notes"],
          howToCheck: "Read",
          whatToReturn: "List",
          approvalBoundaries: "Ask",
          failureHandling: "Stop",
        },
      };
    if (procedure === "routines/offer")
      return { name: "Orders", prompt: "Read paid orders.", frequency: "weekly", time: "14:30" };
    if (procedure === "routines/list")
      return [
        {
          ...(await normal(procedure))[0],
          crons: ["0 9 * * *"],
          active: false,
          notify: true,
          githubEnabled: false,
          webhookEnabled: false,
          messageProvider: null,
        },
      ];
    if (
      procedure === "routines/create" ||
      procedure === "routines/createFromOffer" ||
      procedure === "routines/update"
    )
      return { id: "routine-1", botId: "bot-1", ...input };
    return normal(procedure, input);
  });
  await act(async () => root.render(<RoutineEditor />));
}

async function setRoutineField(label: string, value: string) {
  await edit(container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!, value);
}

function addRoutineTrigger(key: string) {
  return selectRoutineOption("Add a trigger", key);
}

async function selectRoutineOption(label: string, key: string) {
  const picker = container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
  expect([...picker.options].some((option) => option.value === key)).toBe(true);
  await act(async () => {
    picker.value = key;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

const privateBot = {
  chatAccess: { kind: "member", grant: "private", sharedChat: false },
};

it("creates a private timer without loading owner settings or offering external triggers", async () => {
  await openRoutineEditor(false, privateBot, undefined, undefined, "private");
  await setRoutineField("Name", "My daily review");
  await setRoutineField("Instructions", "Review my notes.");
  const picker = container.querySelector<HTMLSelectElement>('select[aria-label="Add a trigger"]')!;
  expect([...picker.options].map((item) => item.value).filter(Boolean)).toEqual(["schedule"]);
  for (const route of [
    "models/list",
    "models/credentials",
    "messaging/status",
    "messaging/installations/list",
    "connections/list",
  ])
    expect(routineRequests(route)).toHaveLength(0);
  expect(container.textContent).not.toContain("Send replies to linked chat");
  await act(async () => button("Create").click());
  expect(routineRequests("routines/create")[0]?.[1]).toMatchObject({
    memberGrant: "private",
    botId: "bot-1",
    prompt: "Review my notes.",
    crons: ["0 9 * * *"],
  });
  expect(state.back).toHaveBeenCalledOnce();
});

it("protects an inline timer draft until it is saved or cancelled", async () => {
  const normal = state.rpc.getMockImplementation()!;
  const routine = { ...(await normal("routines/list"))[0], crons: ["0 9 * * *"] };
  state.rpc.mockImplementation(async (procedure, input) => {
    if (procedure === "routines/list") return [routine];
    if (procedure === "routines/update") return { ...routine, ...input };
    return normal(procedure, input);
  });
  state.params.memberGrant = "private";
  state.headers = true;
  await act(async () => root.render(<RoutineDetail />));
  await act(async () => button("Edit schedule").click());
  await act(async () => button("Set first run").click());
  expect(button("Edit").disabled).toBe(true);
  await act(async () => button("Edit").click());
  expect(state.push).not.toHaveBeenCalled();
  await act(async () => button("Cancel").click());
  expect(button("Edit").disabled).toBe(false);
  await act(async () => button("Edit schedule").click());
  await act(async () => button("Set first run").click());
  await act(async () => button("Save").click());
  expect(button("Edit").disabled).toBe(false);
});

it("opens an existing private timer with the original grant and patches only its prompt", async () => {
  state.params.memberGrant = "private";
  state.headers = true;
  await act(async () => root.render(<RoutineDetail />));
  await act(async () => button("Edit").click());
  expect(state.push).toHaveBeenCalledWith({
    pathname: "/routine-edit",
    params: {
      botId: "bot-1",
      spaceId: "space-1",
      routineId: "routine-1",
      memberGrant: "private",
    },
  });
  await openRoutineEditor(true, privateBot, undefined, undefined, "private");
  expect(routineRequests("routines/list").at(-1)?.[1]).toEqual({
    botId: "bot-1",
    memberGrant: "private",
  });
  await setRoutineField("Instructions", "New private prompt");
  await act(async () => button("Save").click());
  expect(routineRequests("routines/update")[0]?.[1]).toEqual({
    memberGrant: "private",
    routineId: "routine-1",
    prompt: "New private prompt",
  });
});

it.each([
  [{}, "private"],
  [privateBot, "stale"],
  [privateBot, undefined],
  [{ chatAccess: { ...privateBot.chatAccess, sharedChat: true } }, "private"],
] as const)(
  "refuses a mismatched timer destination before listing routines %j",
  async (bot, grant) => {
    await openRoutineEditor(true, bot, undefined, undefined, grant);
    expect(container.textContent).toContain("This page isn't available");
    expect(routineRequests("routines/list")).toHaveLength(0);
  },
);

it.each(["skill", "offer"])("rejects a member timer seeded from an owner %s", async (source) => {
  await openRoutineEditor(
    false,
    privateBot,
    source === "offer" ? "offer" : undefined,
    source === "skill" ? "skill" : undefined,
    "private",
  );
  expect(container.textContent).toContain("This page isn't available");
  expect(routineRequests("routines/offer")).toHaveLength(0);
  expect(routineRequests("skills/get")).toHaveLength(0);
});

it("removes private draft content when access is revoked on save", async () => {
  await openRoutineEditor(true, privateBot, undefined, undefined, "private");
  await setRoutineField("Instructions", "My private draft");
  state.rpc.mockRejectedValueOnce(Object.assign(new Error("Forbidden"), { status: 403 }));
  await act(async () => button("Save").click());
  expect(container.querySelector('input[aria-label="Instructions"]')).toBeNull();
  expect(container.textContent).toContain("This page isn't available");
  expect(state.back).not.toHaveBeenCalled();
});

it("keeps a taught skill separate from an offered routine", async () => {
  await openRoutineEditor(false, {}, undefined, "lesson");
  await act(async () => button("Create").click());
  expect(routineRequests("routines/create")[0]?.[1]).toMatchObject({
    name: "Sort notes",
    prompt: expect.stringContaining("Run taught skill: Sort notes"),
  });
  expect(routineRequests("routines/createFromOffer")).toHaveLength(0);
});

it("rejects a link combining a taught skill and an offer before loading either draft", async () => {
  await openRoutineEditor(false, {}, "report", "lesson");
  expect(container.textContent).toContain("Routine link is incomplete");
  expect(routineRequests("skills/get")).toHaveLength(0);
  expect(routineRequests("routines/offer")).toHaveLength(0);
});

it("lets the owner explicitly save the suggested schedule without changing a field", async () => {
  await openRoutineEditor(false, {}, "report");
  expect(routineRequests("routines/createFromOffer")).toHaveLength(0);
  expect(button("Create").disabled).toBe(false);
  await act(async () => button("Create").click());
  expect(routineRequests("routines/createFromOffer")[0]?.[1]).toMatchObject({
    botId: "bot-1",
    offerMessageId: "report",
    name: "Orders",
    prompt: "Read paid orders.",
    crons: ["30 14 * * 1"],
  });
  expect(routineRequests("routines/create")).toHaveLength(0);
  expect(state.back).toHaveBeenCalledOnce();
});

it("lets the owner retry the same offer after a lost response", async () => {
  await openRoutineEditor(false, {}, "report");
  state.rpc.mockRejectedValueOnce(new TypeError("Network request failed"));
  await act(async () => button("Create").click());
  expect(button("Create").disabled).toBe(false);
  expect(state.back).not.toHaveBeenCalled();
  await act(async () => button("Create").click());
  const saves = routineRequests("routines/createFromOffer");
  expect(saves).toHaveLength(2);
  expect(saves[1]?.[1]).toEqual(saves[0]?.[1]);
  expect(state.back).toHaveBeenCalledOnce();
});

it("loads only the referenced suggestion and waits for an explicit edited save", async () => {
  await openRoutineEditor(false, {}, "report");
  expect(routineRequests("routines/offer")[0]?.[1]).toEqual({
    botId: "bot-1",
    messageId: "report",
  });
  expect(routineRequests("routines/create")).toHaveLength(0);
  await setRoutineField("Instructions", "Use the last complete week.");
  await act(async () => button("Create").click());
  expect(routineRequests("routines/createFromOffer")[0]?.[1]).toMatchObject({
    botId: "bot-1",
    offerMessageId: "report",
    name: "Orders",
    prompt: "Use the last complete week.",
    timezone: "Asia/Taipei",
    crons: ["30 14 * * 1"],
  });
});

it("creates one routine in the verified Space and keeps Save locked until the sheet closes", async () => {
  await openRoutineEditor();
  expect(button("Create").disabled).toBe(true);
  await setRoutineField("Name", "Morning");
  await setRoutineField("Instructions", "List my tasks.");
  await act(async () => button("Create").click());
  expect(state.back).toHaveBeenCalledOnce();
  await act(async () => button("Create").click());
  const calls = routineRequests("routines/create");
  expect(calls).toHaveLength(1);
  expect(calls[0]?.[1]).toMatchObject({
    botId: "bot-1",
    timezone: "Asia/Taipei",
    crons: ["0 9 * * *"],
    name: "Morning",
    prompt: "List my tasks.",
  });
  expect(calls[0]?.[2].requestContext.headers["x-rakazo-space-id"]).toBe("space-1");
});

it("does not replay a create when the server may have accepted it", async () => {
  await openRoutineEditor();
  await setRoutineField("Name", "Morning");
  await setRoutineField("Instructions", "Review");
  state.rpc.mockRejectedValueOnce(new TypeError("Network request failed"));
  await act(async () => button("Create").click());
  expect(button("Create").disabled).toBe(true);
  expect(container.textContent).toContain("Check the routine list");
  await act(async () => button("Done").click());
  expect(state.back).toHaveBeenCalledOnce();
  expect(routineRequests("routines/create")).toHaveLength(1);
});

it("lets a rejected request retry when no routine was created and blocks incomplete responses", async () => {
  await openRoutineEditor();
  await setRoutineField("Name", "Morning");
  await setRoutineField("Instructions", "Review");
  for (const error of [
    new AiConsentBlocked("Consent unavailable", new TypeError("Network request failed")),
    Object.assign(new Error("Invalid name"), { status: 400 }),
  ]) {
    state.rpc.mockRejectedValueOnce(error);
    await act(async () => button("Create").click());
    expect(button("Create").disabled).toBe(false);
  }
  state.rpc.mockRejectedValueOnce(
    new Error("Unreadable", { cause: new SyntaxError("Unexpected end of JSON") }),
  );
  await act(async () => button("Create").click());
  expect(button("Create").disabled).toBe(true);
});

it("creates an event-only routine and keeps an invalid trigger editable without posting", async () => {
  await openRoutineEditor();
  await setRoutineField("Name", "Review changes");
  await setRoutineField("Instructions", "Summarize");
  state.rpc.mockResolvedValueOnce([
    {
      id: "account-a",
      displayName: "Example",
      provider: "google-drive",
      status: "connected",
      connectorId: "native",
    },
  ]);
  await addRoutineTrigger("event");
  await act(async () => button("Remove schedule").click());
  await act(async () => button("Create").click());
  expect(routineRequests("routines/create")).toHaveLength(0);
  await selectRoutineOption("Account", "account-a");
  await selectRoutineOption("Event", "drive.file_changed");
  await setRoutineField("File ID", "file-a");
  await act(async () => button("Create").click());
  expect(routineRequests("routines/create")[0]?.[1]).toMatchObject({
    crons: [],
    nativeTriggers: [
      { connectionId: "account-a", spec: { kind: "drive.file_changed", fileId: "file-a" } },
    ],
  });
});

it("offers a Slack trigger only for an eligible Bot installation", async () => {
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation(async (procedure: string, input: unknown) => {
    if (procedure === "messaging/installations/list")
      return { available: true, workspaces: [{ botId: "bot-1", status: "active" }] };
    return normal(procedure, input);
  });
  await openRoutineEditor(true);
  await addRoutineTrigger("slack");
  await act(async () => button("Save").click());
  expect(routineRequests("routines/update")[0]?.[1]).toEqual({
    routineId: "routine-1",
    messageProvider: "slack",
  });
});

it("updates only the instructions and keeps the previous pause and model choices", async () => {
  await openRoutineEditor(true);
  await setRoutineField("Instructions", "Review the latest tasks");
  await act(async () => button("Save").click());
  expect(routineRequests("routines/update")[0]?.[1]).toEqual({
    routineId: "routine-1",
    prompt: "Review the latest tasks",
  });
  expect(state.back).toHaveBeenCalledOnce();
});

it("saves a webhook condition with keywords and a nested field from the mobile editor", async () => {
  await openRoutineEditor(false, { webhookConfigured: true });
  await setRoutineField("Name", "Monitor orders");
  await setRoutineField("Instructions", "Summarize updates.");
  await addRoutineTrigger("webhook");
  await act(async () => button("Add conditions").click());
  await setRoutineField("Any keyword, separated by commas", "ready，running");
  await act(async () => button("Add field").click());
  await setRoutineField("Field path", "items.0.状态");
  await setRoutineField("Equals", "active");
  await act(async () => button("Create").click());
  expect(routineRequests("routines/create")[0]?.[1]).toMatchObject({
    webhookEnabled: true,
    webhookFilter: {
      keywords: ["ready", "running"],
      fields: [{ path: "items.0.状态", value: "active" }],
    },
  });
  expect(routineRequests("bots/rotateWebhookSecret")).toHaveLength(0);
});

it("keeps GitHub delivery URLs separate from generic webhooks and never rotates on selection", async () => {
  await openRoutineEditor(false, { webhookConfigured: true });
  await addRoutineTrigger("github");
  await act(async () => button("Copy GitHub URL").click());
  expect(setStringAsync).toHaveBeenLastCalledWith(
    "https://api.example.test/api/v1/bots/bot-1/github",
  );
  await addRoutineTrigger("webhook");
  await act(async () => button("Copy webhook URL").click());
  expect(setStringAsync).toHaveBeenLastCalledWith(
    "https://api.example.test/api/v1/bots/bot-1/webhook",
  );
  expect(routineRequests("bots/rotateWebhookSecret")).toHaveLength(0);
});

it("requires confirmation for a new webhook key and rechecks the Bot before creating it", async () => {
  await openRoutineEditor();
  await addRoutineTrigger("webhook");
  expect(routineRequests("bots/rotateWebhookSecret")).toHaveLength(0);
  await act(async () => button("Set up webhook").click());
  const buttons = state.alert.mock.lastCall?.[2];
  expect(buttons[0].style).toBe("cancel");
  state.rpc.mockResolvedValueOnce({ id: "bot-1", spaceId: "space-1", webhookConfigured: true });
  await act(async () => buttons[1].onPress());
  expect(routineRequests("bots/get")).toHaveLength(2);
  expect(routineRequests("bots/rotateWebhookSecret")).toHaveLength(0);
  expect(button("Copy webhook URL")).toBeTruthy();
});

it.each([{ archivedAt: "2026-01-02T00:00:00Z" }, { chatAccess: { kind: "member" } }])(
  "refuses an unavailable bot before opening a routine editor",
  async (bot) => {
    await openRoutineEditor(true, bot);
    expect(container.textContent).toContain("This page isn't available");
    expect(routineRequests("routines/list")).toHaveLength(0);
  },
);

it("does not save a draft or dismiss its new destination after a Space change", async () => {
  await openRoutineEditor(true);
  await setRoutineField("Name", "Changed");
  state.spaceGeneration++;
  await act(async () => button("Save").click());
  expect(routineRequests("routines/update")).toHaveLength(0);
  expect(state.back).not.toHaveBeenCalled();
});

it("confirms each manual run and reuses its nonce only until a successful receipt", async () => {
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation(async (procedure: string, input: unknown) => {
    if (procedure === "routines/testRun") {
      if (routineRequests(procedure).length === 1) throw new TypeError("Network request failed");
      if (routineRequests(procedure).length === 2) return {};
      return { runId: "run-a" };
    }
    return normal(procedure, input);
  });
  await act(async () => root.render(<RoutineDetail />));
  for (let i = 0; i < 4; i++) {
    await act(async () => button("Run now").click());
    const actions = state.alert.mock.lastCall?.[2];
    expect(actions[0].style).toBe("cancel");
    expect(routineRequests("routines/testRun")).toHaveLength(i);
    await act(async () => actions[1].onPress());
  }
  const nonces = routineRequests("routines/testRun").map(([, input]) => input.clientNonce);
  expect(nonces[0]).toBeTruthy();
  expect(nonces[1]).toBe(nonces[0]);
  expect(nonces[2]).toBe(nonces[1]);
  expect(nonces[3]).not.toBe(nonces[2]);
});

it("ignores stale deletion confirmations, and closes only after confirmed deletion succeeds", async () => {
  await act(async () => root.render(<RoutineDetail />));
  await act(async () => button("Delete routine").click());
  const remove = state.alert.mock.lastCall?.[2][1];
  expect(remove.style).toBe("destructive");
  expect(routineRequests("routines/remove")).toHaveLength(0);
  state.sessionGeneration++;
  await act(async () => root.render(<RoutineDetail />));
  await act(async () => remove.onPress());
  expect(routineRequests("routines/remove")).toHaveLength(0);
  await act(async () => button("Delete routine").click());
  state.rpc.mockResolvedValueOnce({ ok: true });
  await act(async () => state.alert.mock.lastCall?.[2][1].onPress());
  expect(routineRequests("routines/remove")[0]?.[1]).toEqual({ routineId: "routine-1" });
  expect(state.back).toHaveBeenCalledOnce();
});

it("saves a repeat's first run through the mobile Routine editor, then pauses without reposting it", async () => {
  const normal = state.rpc.getMockImplementation()!;
  const original = (await normal("routines/list"))[0];
  const nextRunAt = new Date(Date.now() + 6 * 86_400_000).toISOString();
  const routine = { ...original, crons: ["0 9 * * *"], timezone: "Asia/Taipei", nextRunAt };
  state.rpc.mockImplementation(async (procedure: string, input: Record<string, unknown>) => {
    if (procedure === "routines/list") return [routine];
    if (procedure === "routines/update") {
      return { ...routine, ...input, nextRunAt: input.active === false ? null : nextRunAt };
    }
    return normal(procedure, input);
  });
  await act(async () => root.render(<RoutineDetail />));
  expect(container.textContent).toContain("Next run:");
  await act(async () => button("Edit schedule").click());
  await act(async () => button("Set first run").click());
  await act(async () => button("Select first date").click());
  await act(async () => button("Save").click());
  const updates = () =>
    state.rpc.mock.calls.filter(([procedure]) => procedure === "routines/update");
  expect(updates()[0]?.[1]).toEqual({
    routineId: "routine-1",
    startAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/),
  });
  await act(async () => button("Edit schedule").click());
  await act(async () => button("Select time of day").click());
  await act(async () => button("Save").click());
  expect(updates()[1]?.[1]).toEqual({
    routineId: "routine-1",
    crons: ["17 9 * * *"],
    intervalBased: false,
  });
  await act(async () => button("Pause").click());
  expect(updates()[2]?.[1]).toEqual({ routineId: "routine-1", active: false });
  expect(container.textContent).not.toContain("Next run:");
  expect(button("Resume")).toBeTruthy();
});

it("keeps the submitted timing draft while a save is waiting for its receipt", async () => {
  const pending = deferred<unknown>();
  const normal = state.rpc.getMockImplementation()!;
  const original = (await normal("routines/list"))[0];
  const routine = { ...original, crons: ["0 9 * * *"], timezone: "UTC" };
  const writes: unknown[] = [];
  state.rpc.mockImplementation(async (procedure: string, input: unknown) => {
    if (procedure === "routines/list") return [routine];
    if (procedure !== "routines/update") return normal(procedure, input);
    writes.push(input);
    return writes.length === 1 ? pending.promise : { ...routine, ...(input as object) };
  });
  await act(async () => root.render(<RoutineDetail />));
  await act(async () => button("Edit schedule").click());
  await act(async () => button("Set first run").click());
  await act(async () => button("Save").click());
  expect(button("Use next occurrence").disabled).toBe(true);
  await act(async () => button("Select first date").click());
  await act(async () => pending.reject(new Error("Fixture save failed")));
  await act(async () => button("Save").click());
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
});

it("preserves the selected first run after concurrent timezone and cadence changes", async () => {
  const normal = state.rpc.getMockImplementation()!;
  const original = (await normal("routines/list"))[0];
  const routine = {
    ...original,
    crons: ["0 9 * * *"],
    timezone: "UTC",
    startAt: "2027-11-06T06:30:00.000Z",
  };
  state.rpc.mockImplementation(async (procedure: string, input: Record<string, unknown>) => {
    if (procedure === "routines/list") return [routine];
    if (procedure === "routines/update")
      return { ...routine, ...input, timezone: "America/New_York", crons: ["0 10 * * *"] };
    return normal(procedure, input);
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2027-11-06T00:00:00Z"));
  try {
    await act(async () => root.render(<RoutineDetail />));
    await act(async () => button("Edit schedule").click());
    await act(async () => button("Select first date").click());
    const selected = "2027-11-07T06:30:00.000Z";
    expect(button("Select first date").getAttribute("data-value")).toBe(selected);
    await chooseRoutineModel("model-b");
    await act(async () => button("Save model").click());
    expect(button("Select first date").getAttribute("data-value")).toBe(selected);
    await act(async () => button("Save").click());
    const updates = state.rpc.mock.calls.filter(([procedure]) => procedure === "routines/update");
    expect(updates[1]?.[1]).toEqual({ routineId: "routine-1", startAt: selected });
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the verified Routine Space when the server default changes before Save", async () => {
  state.spaceId = null;
  const normal = state.rpc.getMockImplementation()!;
  let defaultSpace = "space-1";
  state.rpc.mockImplementation(async (p: string, input: unknown) => {
    if (p === "me") return { spaceId: defaultSpace };
    if (p === "routines/update")
      return { ...(await normal("routines/list"))[0], ...(input as object) };
    return normal(p, input);
  });
  await act(async () => root.render(<RoutineDetail />));
  defaultSpace = "space-2";
  await chooseRoutineModel("model-b");
  await act(async () => button("Save model").click());
  const update = state.rpc.mock.calls.find(([p]) => p === "routines/update");
  expect(update?.[2]?.requestContext.headers["x-rakazo-space-id"]).toBe("space-1");
  expect(state.rpc.mock.calls.filter(([p]) => p === "me")).toHaveLength(1);
  expect(state.spaceId).toBeNull();
});

it("retains a pending write gate and fences a previous editable handler when the same Routine becomes readonly", async () => {
  const saving = deferred<unknown>();
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((p: string, input: unknown) =>
    p === "routines/update" ? saving.promise : normal(p, input),
  );
  await act(async () => root.render(<RoutineDetail />));
  await chooseRoutineModel("model-b");
  await act(async () => button("Save model").click());
  state.params = { ...state.params, readOnly: "1", origin: "profile" };
  await act(async () => root.render(<RoutineDetail />));
  await act(async () =>
    saving.resolve({ ...(await normal("routines/list"))[0], prompt: "Old saved prompt" }),
  );
  expect(container.textContent).toContain("Review");
  expect(container.textContent).not.toContain("Old saved prompt");
  expect(container.textContent).not.toContain("Save model");
  expect(state.rpc.mock.calls.filter(([p]) => p === "routines/update")).toHaveLength(1);
});

it("keeps an already dispatched backup write locked while acknowledging a connection save", async () => {
  const normal = state.rpc.getMockImplementation()!;
  const saving = deferred<unknown>();
  let revision = 7;
  let writes = 0;
  state.rpc.mockImplementation(async (procedure: string, input: unknown) => {
    if (procedure === "models/credentials")
      return [{ ...credential, connectionRevision: revision }];
    if (procedure === "models/backups")
      return [
        { provider: "openai-compatible", modelId: "model-a", modelCredentialId: "connection-a" },
        { provider: "openai-compatible", modelId: "model-b", modelCredentialId: "connection-a" },
      ];
    if (procedure === "models/connect") {
      revision = 9;
      return { ...credential, connectionRevision: revision };
    }
    if (procedure === "models/setBackups") return ++writes === 1 ? saving.promise : input;
    return normal(procedure, input);
  });
  await act(async () => root.render(<Models />));
  await act(async () =>
    button("Move Server · https://models.example.test/v1 · model-a down").click(),
  );
  await act(async () => button("Save backups").click());
  const first = state.rpc.mock.calls.find(([name]) => name === "models/setBackups")?.[1];
  await act(async () => button("Save").click());
  expect(button("Save backups").disabled).toBe(true);
  expect(first).toEqual([
    {
      provider: "openai-compatible",
      modelId: "model-b",
      modelCredentialId: "connection-a",
      expectedRevision: 7,
    },
    {
      provider: "openai-compatible",
      modelId: "model-a",
      modelCredentialId: "connection-a",
      expectedRevision: 7,
    },
  ]);
  expect(writes).toBe(1);
  await act(async () => saving.resolve(first));
  await act(async () =>
    button("Move Server · https://models.example.test/v1 · model-b down").click(),
  );
  await act(async () => button("Save backups").click());
  expect(state.rpc.mock.calls.filter(([name]) => name === "models/setBackups")[1]?.[1]).toEqual([
    {
      provider: "openai-compatible",
      modelId: "model-a",
      modelCredentialId: "connection-a",
      expectedRevision: 9,
    },
    {
      provider: "openai-compatible",
      modelId: "model-b",
      modelCredentialId: "connection-a",
      expectedRevision: 9,
    },
  ]);
});

it("retains a staged unavailable backup and its captured revision after a connection save", async () => {
  const normal = state.rpc.getMockImplementation()!;
  let saved = false;
  state.rpc.mockImplementation(async (procedure: string, input: unknown) => {
    const connection = saved
      ? { ...credential, enabledModelIds: ["model-a"], connectionRevision: 9 }
      : credential;
    if (procedure === "models/credentials") return [connection];
    if (procedure === "models/backups")
      return [
        { provider: "openai-compatible", modelId: "model-a", modelCredentialId: "connection-a" },
      ];
    if (procedure === "models/connect") {
      saved = true;
      return { ...credential, enabledModelIds: ["model-a"], connectionRevision: 9 };
    }
    if (procedure === "models/setBackups") return input;
    return normal(procedure, input);
  });
  await act(async () => root.render(<Models />));
  await act(async () => button("Add connected model").click());
  const choice = backupAction();
  await act(async () => choice.click());
  const enabledModel = container.querySelector<HTMLInputElement>('input[aria-label="model-b"]');
  if (!enabledModel) throw new Error("Missing enabled model switch");
  await act(async () => enabledModel.click());
  await act(async () => button("Save").click());
  expect(container.textContent).toContain("Not connected");
  await act(async () => button("Save backups").click());
  expect(state.rpc.mock.calls.find(([name]) => name === "models/setBackups")?.[1]).toEqual([
    {
      provider: "openai-compatible",
      modelId: "model-a",
      modelCredentialId: "connection-a",
      expectedRevision: 9,
    },
    {
      provider: "openai-compatible",
      modelId: "model-b",
      modelCredentialId: "connection-a",
      expectedRevision: 7,
    },
  ]);
});

it("reconciles backups after this screen renews a subscription connection", async () => {
  const normal = state.rpc.getMockImplementation()!;
  const entry = {
    provider: "subscription",
    providerName: "Subscription",
    id: "model-a",
    label: "Model A",
    billing: "",
    auth: "oauth",
    signIn: "device-code",
  };
  const connection = {
    ...credential,
    provider: "subscription",
    label: "Subscription",
    baseUrl: undefined,
  };
  let revision = 7;
  state.rpc.mockImplementation(async (procedure: string, input: unknown) => {
    if (procedure === "me")
      return {
        userId: "user-1",
        spaceId: "space-1",
        defaultProvider: "subscription",
        defaultModel: "model-a",
      };
    if (procedure === "models/list") return [entry, { ...entry, id: "model-b", label: "Model B" }];
    if (procedure === "models/credentials")
      return [{ ...connection, connectionRevision: revision }];
    if (procedure === "models/backups")
      return [
        { provider: "subscription", modelId: "model-a", modelCredentialId: "connection-a" },
        { provider: "subscription", modelId: "model-b", modelCredentialId: "connection-a" },
      ];
    if (procedure === "models/beginOAuth")
      return {
        loginId: "login-a",
        mode: "device-code",
        verificationUri: "https://auth.example.test",
        userCode: "CODE",
        expiresInSeconds: 600,
      };
    if (procedure === "models/completeOAuth") return { status: "ready" };
    if (procedure === "models/finishOAuth") {
      revision = 9;
      return { ...connection, connectionRevision: revision };
    }
    if (procedure === "models/setBackups") return input;
    return normal(procedure, input);
  });
  await act(async () => root.render(<Models />));
  await act(async () => button("Move Subscription · Model A down").click());
  await act(async () => button("Sign in again").click());
  await act(async () => button("Save backups").click());
  expect(state.rpc.mock.calls.find(([name]) => name === "models/setBackups")?.[1]).toEqual([
    {
      provider: "subscription",
      modelId: "model-b",
      modelCredentialId: "connection-a",
      expectedRevision: 9,
    },
    {
      provider: "subscription",
      modelId: "model-a",
      modelCredentialId: "connection-a",
      expectedRevision: 9,
    },
  ]);
});

it.each([undefined, "gpt-6.1-sol"])(
  "shows the saved Codex model after sign-in (user chose %s)",
  async (choice) => {
    const normal = state.rpc.getMockImplementation()!;
    const provider = "openai-codex";
    const entry = {
      provider,
      providerName: "ChatGPT Plus/Pro",
      id: "gpt-6-luna",
      label: "GPT-6 Luna",
      billing: "",
      auth: "oauth",
      signIn: "device-code",
    };
    const saved = {
      id: "fixture-codex-connection",
      provider,
      label: entry.providerName,
      authKind: "oauth",
      isDefault: true,
      hasKey: false,
      modelId: "gpt-6.2-sol",
      connectionRevision: 1,
    };
    let signedIn = false;
    state.rpc.mockImplementation(async (procedure: string, input: unknown) => {
      if (procedure === "me")
        return {
          userId: "user-1",
          spaceId: "space-1",
          defaultProvider: provider,
          defaultModel: signedIn ? saved.modelId : entry.id,
          defaultModelCredentialId: signedIn ? saved.id : null,
        };
      if (procedure === "models/list")
        return [
          entry,
          { ...entry, id: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
          ...(signedIn ? [{ ...entry, id: saved.modelId, label: "GPT-6.2 Sol" }] : []),
        ];
      if (procedure === "models/credentials") return signedIn ? [saved] : [];
      if (procedure === "models/beginOAuth")
        return {
          loginId: "fixture-login",
          mode: "device-code",
          verificationUri: "https://auth.example.test",
          userCode: "CODE",
          expiresInSeconds: 600,
        };
      if (procedure === "models/completeOAuth") return { status: "ready" };
      if (procedure === "models/finishOAuth") {
        signedIn = true;
        return saved;
      }
      return normal(procedure, input);
    });
    await act(async () => root.render(<Models />));
    if (choice) await act(async () => button("GPT-6.1 Sol").click());
    await act(async () => button("Sign in").click());
    expect(state.rpc.mock.calls.find(([name]) => name === "models/beginOAuth")?.[1]).toMatchObject({
      provider,
      modelId: choice,
    });
    expect(AccessibilityInfo.announceForAccessibility).toHaveBeenLastCalledWith(
      "Connected and using gpt-6.2-sol.",
    );
    expect(button("GPT-6.2 Sol").getAttribute("aria-pressed")).toBe("true");
  },
);

it("keeps a newer revision captured by an explicit backup retry", async () => {
  const normal = state.rpc.getMockImplementation()!;
  let revision = 7;
  let retry = false;
  state.rpc.mockImplementation(async (procedure: string, input: unknown) => {
    if (procedure === "models/credentials")
      return [{ ...credential, connectionRevision: revision }];
    if (procedure === "models/backups") {
      if (!retry) throw new Error("Backup service unavailable");
      return [
        { provider: "openai-compatible", modelId: "model-a", modelCredentialId: "connection-a" },
        { provider: "openai-compatible", modelId: "model-b", modelCredentialId: "connection-a" },
      ];
    }
    if (procedure === "models/connect") {
      revision = 8;
      return { ...credential, connectionRevision: revision };
    }
    if (procedure === "models/setDefault") {
      revision = 9;
      return undefined;
    }
    if (procedure === "models/setBackups") return input;
    return normal(procedure, input);
  });
  await act(async () => root.render(<Models />));
  await act(async () => button("Save").click());
  await chooseServerModel("model-b");
  await act(async () => button("Use this model").click());
  retry = true;
  await act(async () => button("Retry").click());
  await act(async () =>
    button("Move Server · https://models.example.test/v1 · model-a down").click(),
  );
  await act(async () => button("Save backups").click());
  expect(state.rpc.mock.calls.find(([name]) => name === "models/setBackups")?.[1]).toEqual([
    {
      provider: "openai-compatible",
      modelId: "model-b",
      modelCredentialId: "connection-a",
      expectedRevision: 9,
    },
    {
      provider: "openai-compatible",
      modelId: "model-a",
      modelCredentialId: "connection-a",
      expectedRevision: 9,
    },
  ]);
});

it("discards acknowledged backup revisions when another server becomes the owner", async () => {
  const normal = state.rpc.getMockImplementation()!;
  const other = {
    ...credential,
    id: "connection-b",
    label: "Other",
    isDefault: false,
    connectionRevision: 5,
  };
  let savedFirst = false;
  let retry = false;
  state.rpc.mockImplementation(async (procedure: string, input: { credentialId?: string }) => {
    const replacement = state.apiBase === "https://replacement.example.test";
    if (procedure === "models/credentials")
      return [
        { ...credential, connectionRevision: replacement ? 3 : savedFirst ? 8 : 7 },
        { ...other, connectionRevision: replacement ? 6 : 5 },
      ];
    if (procedure === "models/backups") {
      if (!retry) throw new Error("Backup service unavailable");
      return [
        { provider: "openai-compatible", modelId: "model-a", modelCredentialId: "connection-a" },
        { provider: "openai-compatible", modelId: "model-b", modelCredentialId: "connection-a" },
      ];
    }
    if (procedure === "models/connect") {
      savedFirst = true;
      return input.credentialId === "connection-a"
        ? { ...credential, connectionRevision: 8 }
        : { ...other, connectionRevision: 6 };
    }
    if (procedure === "models/setBackups") return input;
    return normal(procedure, input);
  });
  await act(async () => root.render(<Models />));
  await act(async () => button("Save").click());
  state.apiBase = "https://replacement.example.test";
  const picker = container.querySelector<HTMLSelectElement>('select[aria-label="Connection"]');
  if (!picker) throw new Error("Missing connection picker");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(
      picker,
      "connection-b",
    );
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => button("Save").click());
  retry = true;
  await act(async () => button("Retry").click());
  await act(async () =>
    button("Move Server · https://models.example.test/v1 · model-a down").click(),
  );
  await act(async () => button("Save backups").click());
  expect(state.rpc.mock.calls.find(([name]) => name === "models/setBackups")?.[1]).toEqual([
    {
      provider: "openai-compatible",
      modelId: "model-b",
      modelCredentialId: "connection-a",
      expectedRevision: 3,
    },
    {
      provider: "openai-compatible",
      modelId: "model-a",
      modelCredentialId: "connection-a",
      expectedRevision: 3,
    },
  ]);
});

it.each(["space", "session"] as const)(
  "still ignores refocus metadata from an earlier %s epoch",
  async (scope) => {
    await act(async () => root.render(<Models />));
    const gate = deferred<Array<typeof credential>>();
    state.rpc
      .mockImplementationOnce(async () => ({
        userId: "user-1",
        spaceId: "space-1",
        defaultProvider: "openai-compatible",
        defaultModel: "model-a",
      }))
      .mockImplementationOnce(async () => catalog)
      .mockImplementationOnce(() => gate.promise)
      .mockImplementationOnce(async () => ({ references: [] }));
    await refocus();
    await edit(baseUrl(), "https://draft.example.test/v1");
    if (scope === "space") state.spaceGeneration += 2;
    else state.sessionGeneration += 2;
    await act(async () => {
      gate.resolve([
        { ...credential, baseUrl: "https://late.example.test/v1", connectionRevision: 9 },
      ]);
      await gate.promise;
    });
    expect(baseUrl().value).toBe("https://draft.example.test/v1");
    expect(
      state.rpc.mock.calls.filter(([procedure]) => procedure === "models/backups"),
    ).toHaveLength(1);
    await refocus();
    expect(button("Add connected model").disabled).toBe(false);
    expect(
      state.rpc.mock.calls.filter(([procedure]) => procedure === "models/backups"),
    ).toHaveLength(2);
  },
);

it.each([
  { locale: "en", labels: ["Minimal", "Low", "Medium", "High", "Extra high", "Max"] },
  { locale: "zh-CN", labels: ["最低", "低", "中", "高", "超高", "最高"] },
  {
    locale: "ru",
    labels: ["Минимальный", "Низкий", "Средний", "Высокий", "Очень высокий", "Макс"],
  },
  { locale: "de", labels: ["Minimal", "Niedrig", "Mittel", "Hoch", "Sehr hoch", "Max."] },
] as const)(
  "uses translated Routine thinking labels and preserves level keys in $locale",
  async ({ locale, labels }) => {
    resetI18nForTests(locale);
    await act(async () => {
      root.render(<RoutineDetail />);
    });
    const thinking = [...container.querySelectorAll("select")].find((entry) =>
      [...entry.options].some((option) => option.value === "xhigh"),
    );
    expect(thinking).toBeDefined();
    expect(
      [...thinking!.options].slice(1).map((option) => [option.value, option.textContent]),
    ).toEqual(
      ["minimal", "low", "medium", "high", "xhigh", "max"].map((key, index) => [
        key,
        labels[index],
      ]),
    );
  },
);

it.each(["models/list", "models/credentials"])(
  "keeps the Routine available when %s fails and retries only model metadata",
  async (failedProcedure) => {
    const normal = state.rpc.getMockImplementation()!;
    let unavailable = true;
    state.rpc.mockImplementation(async (procedure: string, input: Record<string, unknown>) => {
      if (procedure === failedProcedure && unavailable)
        throw Object.assign(new Error("Model service unavailable"), { status: 503 });
      if (procedure === "routines/update")
        return { ...(await normal("routines/list"))[0], ...input };
      return normal(procedure, input);
    });
    await act(async () => root.render(<RoutineDetail />));
    expect(container.textContent).toContain("Review");
    expect(container.textContent).toContain("Model service unavailable");
    expect(container.textContent).not.toContain("Could not load routine");
    await act(async () => button("Open conversation").click());
    expect(state.push).toHaveBeenCalledWith({
      pathname: "/thread",
      params: { botId: "bot-1", name: "Bot" },
    });
    unavailable = false;
    await act(async () => button("Retry").click());
    expect(
      state.rpc.mock.calls.filter(([procedure]) => procedure === "routines/list"),
    ).toHaveLength(1);
    const model = container.querySelector<HTMLSelectElement>('select[aria-label="Model"]');
    if (!model) throw new Error("Missing Routine model picker");
    expect(model.value).toBe(modelOptionKey("openai-compatible", "model-a", "connection-a"));
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(
        model,
        modelOptionKey("openai-compatible", "model-b", "connection-a"),
      );
      model.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => button("Save model").click());
    expect(
      state.rpc.mock.calls.find(([procedure]) => procedure === "routines/update")?.[1],
    ).toMatchObject({
      routineId: "routine-1",
      modelProvider: "openai-compatible",
      modelId: "model-b",
      modelCredentialId: "connection-a",
      expectedRevision: 7,
    });
  },
);

it("edits an explicit Space without changing the selected Space", async () => {
  state.params = { spaceId: "space-2" };
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation(
    async (
      procedure: string,
      input: unknown,
      options: { requestContext?: { headers: Record<string, string> } },
    ) => {
      if (procedure === "me") return { ...(await normal(procedure, input)), spaceId: "space-2" };
      return normal(procedure, input, options);
    },
  );
  await act(async () => root.render(<Models />));
  await act(async () => button("Save").click());
  expect(state.spaceId).toBe("space-1");
  expect(
    state.rpc.mock.calls.filter(([name]) => name.startsWith("models/")).length,
  ).toBeGreaterThan(3);
  for (const [name, , options] of state.rpc.mock.calls) {
    if (name.startsWith("models/"))
      expect(options?.requestContext?.headers["x-rakazo-space-id"]).toBe("space-2");
  }
  expect(state.rpc.mock.calls.some(([name]) => name === "models/connect")).toBe(true);
});

it("revokes the previous settings client before the new target's layout callbacks", async () => {
  let oldClient: ReturnType<typeof useSpaceSettings> | undefined;
  let rejected: Promise<unknown> | undefined;
  function Probe({ target }: { target: string }) {
    const client = useSpaceSettings(target);
    useLayoutEffect(() => {
      if (target === "space-2") oldClient = client;
      else rejected = expect(oldClient!.rpc("models/connect")).rejects.toThrow();
    }, [client, target]);
    return null;
  }
  await act(async () => root.render(<Probe key="space-2" target="space-2" />));
  await act(async () => root.render(<Probe key="space-3" target="space-3" />));
  await rejected;
  expect(state.rpc).not.toHaveBeenCalled();
});

it("opens existing settings from the verified target summary without selecting it", async () => {
  state.params = { spaceId: "space-2", name: "Team space" };
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation(async (name: string, input: unknown) =>
    name === "me" ? { ...(await normal(name, input)), spaceId: "space-2" } : normal(name, input),
  );
  await act(async () => root.render(<SpaceSettings />));
  expect(container.textContent).toContain("Team space");
  await act(async () => button("Models").click());
  expect(state.push).toHaveBeenCalledWith({
    pathname: "/models",
    params: { spaceId: "space-2", name: "Team space" },
  });
  await act(async () => button("Voice").click());
  expect(state.push).toHaveBeenCalledWith({
    pathname: "/voice",
    params: { spaceId: "space-2", name: "Team space" },
  });
  expect(state.spaceId).toBe("space-1");
});

it("does not expose settings when target membership is denied", async () => {
  state.params = { spaceId: "space-2" };
  state.rpc.mockRejectedValue(Object.assign(new Error("Unauthorized"), { status: 401 }));
  await act(async () => root.render(<SpaceSettings />));
  expect(container.textContent).toContain("Unauthorized");
  expect(container.textContent).not.toContain("Models");
  expect(container.textContent).not.toContain("Voice");
  expect(state.rpc.mock.calls.every(([name]) => name === "me")).toBe(true);
});

it("clears model drafts and ignores metadata from a previous target", async () => {
  const oldCredentials = deferred<Array<typeof credential>>();
  const normal = state.rpc.getMockImplementation()!;
  state.params = { spaceId: "space-2" };
  state.rpc.mockImplementation(
    async (
      name: string,
      input: unknown,
      options: { requestContext?: { headers: Record<string, string> } },
    ) => {
      const target = options?.requestContext?.headers["x-rakazo-space-id"];
      if (name === "me") return { ...(await normal(name, input)), spaceId: target };
      if (name === "models/credentials" && target === "space-2") return oldCredentials.promise;
      if (name === "models/credentials")
        return [{ ...credential, baseUrl: "https://current.example.test/v1" }];
      return normal(name, input);
    },
  );
  await act(async () => root.render(<Models />));
  state.params = { spaceId: "space-3" };
  await act(async () => root.render(<Models />));
  expect(baseUrl().value).toBe("https://current.example.test/v1");
  await edit(baseUrl(), "https://draft.example.test/v1");
  await act(async () =>
    oldCredentials.resolve([{ ...credential, baseUrl: "https://old.example.test/v1" }]),
  );
  expect(baseUrl().value).toBe("https://draft.example.test/v1");
  expect(container.textContent).not.toContain("Something went wrong");
  expect(state.spaceId).toBe("space-1");
});

it("cancels a late model sign-in on the target that began it", async () => {
  const late = deferred<{
    loginId: string;
    mode: string;
    verificationUri: string;
    userCode: string;
    expiresInSeconds: number;
  }>();
  const normal = state.rpc.getMockImplementation()!;
  state.params = { spaceId: "space-2" };
  state.rpc.mockImplementation(
    async (
      name: string,
      input: unknown,
      options: { requestContext?: { headers: Record<string, string> } },
    ) => {
      if (name === "me")
        return {
          ...(await normal(name, input)),
          spaceId: options?.requestContext?.headers["x-rakazo-space-id"],
          defaultProvider: "subscription",
          defaultModel: "model-a",
        };
      if (name === "models/list")
        return [
          {
            provider: "subscription",
            providerName: "Subscription",
            id: "model-a",
            label: "Model A",
            billing: "",
            auth: "oauth",
            signIn: "device-code",
          },
        ];
      if (name === "models/credentials") return [];
      if (name === "models/beginOAuth") return late.promise;
      if (name === "models/cancelOAuth") return undefined;
      return normal(name, input);
    },
  );
  await act(async () => root.render(<Models />));
  await act(async () => button("Sign in").click());
  state.params = { spaceId: "space-3" };
  await act(async () => root.render(<Models />));
  await act(async () =>
    late.resolve({
      loginId: "old-b-login",
      mode: "device-code",
      verificationUri: "https://auth.example.test",
      userCode: "CODE",
      expiresInSeconds: 600,
    }),
  );
  const canceled = state.rpc.mock.calls.find(([name]) => name === "models/cancelOAuth");
  expect(canceled?.[1]).toEqual({ loginId: "old-b-login" });
  expect(canceled?.[2].requestContext.headers["x-rakazo-space-id"]).toBe("space-2");
  expect(state.rpc.mock.calls.some(([name]) => name === "models/finishOAuth")).toBe(false);
});

async function chooseRoutineModel(modelId: string) {
  const picker = container.querySelector<HTMLSelectElement>('select[aria-label="Model"]');
  if (!picker) throw new Error("Missing Routine model picker");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(
      picker,
      modelOptionKey("openai-compatible", modelId, "connection-a"),
    );
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it.each(["resolves", "rejects"])(
  "keeps saves serialized when an old Routine save %s after A to B to A",
  async (outcome) => {
    const normal = state.rpc.getMockImplementation()!;
    const template = (await normal("routines/list"))[0];
    const oldSave = deferred<typeof template>();
    const newSave = deferred<typeof template>();
    let returned = false;
    let saves = 0;
    state.rpc.mockImplementation(async (procedure: string, input: Record<string, unknown>) => {
      if (procedure === "routines/list")
        return [
          {
            ...template,
            id: state.params.routineId,
            botId: state.params.botId,
            prompt:
              state.params.botId === "bot-2" ? "Current B" : returned ? "Current A" : "Original A",
          },
        ];
      if (procedure === "models/credentials" && returned)
        return [{ ...credential, connectionRevision: 9 }];
      if (procedure === "routines/update") return ++saves === 1 ? oldSave.promise : newSave.promise;
      return normal(procedure, input);
    });
    await act(async () => root.render(<RoutineDetail />));
    await chooseRoutineModel("model-b");
    await act(async () => button("Save model").click());
    state.params = { botId: "bot-2", routineId: "routine-2" };
    await act(async () => root.render(<RoutineDetail />));
    returned = true;
    state.params = { botId: "bot-1", routineId: "routine-1" };
    await act(async () => root.render(<RoutineDetail />));
    expect(button("Saving…").disabled).toBe(true);
    expect(
      state.rpc.mock.calls.filter(([procedure]) => procedure === "routines/update"),
    ).toHaveLength(1);
    await act(async () => {
      if (outcome === "resolves")
        oldSave.resolve({ ...template, prompt: "Old A saved", modelId: "model-b" });
      else oldSave.reject(new Error("Old A failed"));
    });
    expect(container.textContent).toContain("Current A");
    expect(container.textContent).not.toContain("Old A saved");
    expect(container.textContent).not.toContain("Old A failed");
    await chooseRoutineModel("model-b");
    await act(async () => button("Save model").click());
    expect(
      state.rpc.mock.calls.filter(([procedure]) => procedure === "routines/update")[1]?.[1],
    ).toMatchObject({
      routineId: "routine-1",
      modelCredentialId: "connection-a",
      modelId: "model-b",
      expectedRevision: 9,
    });
    expect(button("Saving…").disabled).toBe(true);
    await act(async () =>
      newSave.resolve({ ...template, prompt: "Current A saved", modelId: "model-b" }),
    );
    expect(container.textContent).toContain("Current A saved");
  },
);

it.each(["models/list", "models/credentials"])(
  "preserves a new Routine model draft when an old %s retry fails late",
  async (procedure) => {
    const normal = state.rpc.getMockImplementation()!;
    const template = (await normal("routines/list"))[0];
    const retry = deferred<unknown[]>();
    let metadataRequests = 0;
    state.rpc.mockImplementation(async (name: string, input: Record<string, unknown>) => {
      if (name === procedure && state.params.botId === "bot-1") {
        if (++metadataRequests === 1) throw new Error("First metadata failure");
        return retry.promise;
      }
      if (name === "routines/list")
        return [
          {
            ...template,
            id: state.params.routineId,
            botId: state.params.botId,
            prompt: "Current routine",
          },
        ];
      if (name === "routines/update") return { ...template, ...input };
      return normal(name, input);
    });
    await act(async () => root.render(<RoutineDetail />));
    await act(async () => button("Retry").click());
    expect(button("Open conversation").disabled).toBe(false);
    state.params = { botId: "bot-2", routineId: "routine-2" };
    await act(async () => root.render(<RoutineDetail />));
    await chooseRoutineModel("model-b");
    await act(async () => retry.reject(new Error("Old metadata failed")));
    expect(container.textContent).toContain("Current routine");
    expect(container.textContent).not.toContain("Old metadata failed");
    expect(container.querySelector<HTMLSelectElement>('select[aria-label="Model"]')?.value).toBe(
      modelOptionKey("openai-compatible", "model-b", "connection-a"),
    );
    await act(async () => button("Save model").click());
    expect(state.rpc.mock.calls.find(([name]) => name === "routines/update")?.[1]).toMatchObject({
      routineId: "routine-2",
      modelId: "model-b",
      modelCredentialId: "connection-a",
      expectedRevision: 7,
    });
  },
);

it.each(["space", "session", "api"] as const)(
  "ignores late optional model failure after the %s owner changes",
  async (owner) => {
    const normal = state.rpc.getMockImplementation()!;
    const metadata = deferred<unknown[]>();
    state.rpc.mockImplementation((procedure: string, input: unknown) =>
      procedure === "models/credentials" ? metadata.promise : normal(procedure, input),
    );
    await act(async () => root.render(<RoutineDetail />));
    expect(container.textContent).toContain("Review");
    if (owner === "space") state.spaceGeneration += 2;
    else if (owner === "session") state.sessionGeneration += 2;
    else state.apiBase = "https://replacement.example.test";
    await act(async () => metadata.reject(new Error("Old owner metadata failed")));
    expect(container.textContent).not.toContain("Old owner metadata failed");
    await act(async () => button("Open conversation").click());
    expect(state.push).not.toHaveBeenCalled();
  },
);

it("sends the native protocol choice and preserves entered header drafts after a conflict", async () => {
  await act(async () => root.render(<Models />));
  await act(async () => button("API protocol").click());
  const menu = vi.mocked(presentMessageActionSheet).mock.calls.at(-1)?.[0];
  await act(async () =>
    menu?.actions.find((entry) => entry.text === "Anthropic Messages")?.onPress(),
  );
  expect(button("API protocol").textContent).toContain("Anthropic Messages");
  await act(async () => button("Custom headers").click());
  await act(async () => button("Add header").click());
  const header = (name: string) =>
    container.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!;
  await edit(header("Header name"), "X-Team");
  await edit(header("Header value"), "en");
  expect(header("Header value").type).toBe("password");
  await act(async () => button("Save").click());
  expect(
    state.rpc.mock.calls.find(([procedure]) => procedure === "models/connect")?.[1],
  ).toMatchObject({
    apiProtocol: "anthropic-messages",
    headers: { "X-Team": "en" },
    credentialId: "connection-a",
    expectedRevision: 7,
  });
  expect(header("Header value").value).toBe("en");
  expect(button("API protocol").textContent).toContain("Anthropic Messages");
  await act(async () => button("Save").click());
  expect(
    state.rpc.mock.calls
      .filter(([procedure]) => procedure === "models/connect")
      .map(([, input]) => input.expectedRevision),
  ).toEqual([7, 7]);
});

it("does not apply a queued native protocol callback while saving", async () => {
  const normal = state.rpc.getMockImplementation()!;
  const saved = deferred<typeof credential>();
  state.rpc.mockImplementation((procedure: string, input: unknown) =>
    procedure === "models/connect" ? saved.promise : normal(procedure, input),
  );
  await act(async () => root.render(<Models />));
  await act(async () => button("API protocol").click());
  const action = vi
    .mocked(presentMessageActionSheet)
    .mock.calls.at(-1)?.[0]
    .actions.find((entry) => entry.text === "Responses");
  await act(async () => {
    button("Save").click();
  });
  expect(button("API protocol").disabled).toBe(true);
  await act(async () => action?.onPress());
  expect(button("API protocol").textContent).toContain("Chat Completions");
  await act(async () => {
    saved.resolve(credential);
    await saved.promise;
  });
});

it("does not silently select a default for an unknown stored native protocol", async () => {
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((procedure: string, input: unknown) =>
    procedure === "models/credentials"
      ? Promise.resolve([{ ...credential, apiProtocol: "future-protocol" }])
      : normal(procedure, input),
  );
  await act(async () => root.render(<Models />));
  expect(button("API protocol").textContent).toContain("Choose a protocol");
  expect(button("Save").disabled).toBe(true);
  expect(state.rpc.mock.calls.some(([procedure]) => procedure === "models/connect")).toBe(false);
});

it("keeps saved native header values absent and sends an explicit empty map to clear them", async () => {
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((procedure: string, input: unknown) =>
    procedure === "models/credentials"
      ? Promise.resolve([{ ...credential, apiProtocol: "responses", headerNames: ["X-Saved"] }])
      : normal(procedure, input),
  );
  await act(async () => root.render(<Models />));
  await act(async () => button("Custom headers").click());
  const value = container.querySelector<HTMLInputElement>('input[aria-label="Header value"]')!;
  expect(value.value).toBe("");
  expect(value.type).toBe("password");
  await act(async () => button("Save").click());
  expect(
    state.rpc.mock.calls.find(([procedure]) => procedure === "models/connect")?.[1].headers,
  ).toBeUndefined();
  await act(async () => button("Remove header").click());
  await act(async () => button("Save").click());
  expect(
    state.rpc.mock.calls.filter(([procedure]) => procedure === "models/connect").at(-1)?.[1],
  ).toMatchObject({
    apiProtocol: "responses",
    headers: {},
    credentialId: "connection-a",
    expectedRevision: 7,
  });
});

it.each(["https://models.example.test/v1", "https://models.example.test/"])(
  "restores untouched saved headers after returning from another native endpoint to %s",
  async (savedAlias) => {
    const normal = state.rpc.getMockImplementation()!;
    state.rpc.mockImplementation((procedure: string, input: unknown) => {
      if (procedure === "models/credentials")
        return Promise.resolve([{ ...credential, headerNames: ["X-Saved"] }]);
      if (procedure === "models/probeOpenAiCompatible") return Promise.resolve({ models: [] });
      return normal(procedure, input);
    });
    await act(async () => root.render(<Models />));
    await act(async () => button("Custom headers").click());
    await edit(baseUrl(), "https://models.example.test/v1x");
    expect(container.querySelector('input[aria-label="Header name"]')).toBeNull();
    await act(async () => button("Find models").click());
    const probe = state.rpc.mock.calls
      .filter(([procedure]) => procedure === "models/probeOpenAiCompatible")
      .at(-1)?.[1];
    expect(probe.headers).toEqual({});
    expect(probe).not.toHaveProperty("credentialId");
    await edit(baseUrl(), savedAlias);
    await act(async () => button("Save").click());
    const saved = state.rpc.mock.calls
      .filter(([procedure]) => procedure === "models/connect")
      .at(-1)?.[1];
    expect(saved).toMatchObject({
      credentialId: "connection-a",
      expectedRevision: 7,
      baseUrl: savedAlias,
    });
    expect(saved.headers).toBeUndefined();
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Header name"]')?.value,
    ).toBe("X-Saved");
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Header value"]')?.value,
    ).toBe("");
  },
);

it("keeps an explicit native saved-header clear when editing only a cosmetic endpoint alias", async () => {
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((procedure: string, input: unknown) =>
    procedure === "models/credentials"
      ? Promise.resolve([{ ...credential, headerNames: ["X-Saved"] }])
      : normal(procedure, input),
  );
  await act(async () => root.render(<Models />));
  await act(async () => button("Custom headers").click());
  await act(async () => button("Remove header").click());
  await edit(baseUrl(), "https://models.example.test/");
  await act(async () => button("Save").click());
  expect(
    state.rpc.mock.calls.filter(([procedure]) => procedure === "models/connect").at(-1)?.[1]
      .headers,
  ).toEqual({});
});

it("returns from manual entry to a saved server model without probing or saving", async () => {
  await act(async () => root.render(<Models />));
  await chooseServerModel("");
  const input = container.querySelector<HTMLInputElement>('input[aria-label="Model id"]')!;
  await edit(input, "custom");
  expect(serverPicker().value).toBe("");
  await chooseServerModel("model-b");
  expect(serverPicker().value).toBe("model-b");
  expect(container.querySelector('input[aria-label="Model id"]')).toBeNull();
  expect(
    state.rpc.mock.calls.some(
      ([name]) => name === "models/connect" || name === "models/probeOpenAiCompatible",
    ),
  ).toBe(false);
});

it("shows all native compatible rows for an empty search and preserves hidden enabled choices", async () => {
  const ids = ["model-a", "model-b", ...Array.from({ length: 9 }, (_, index) => `extra-${index}`)];
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((procedure: string, input: unknown) =>
    procedure === "models/credentials"
      ? Promise.resolve([{ ...credential, enabledModelIds: ids }])
      : normal(procedure, input),
  );
  await act(async () => root.render(<Models />));
  const checks = () => [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  expect(checks()).toHaveLength(11);
  const search = container.querySelector<HTMLInputElement>('input[aria-label="Search models"]')!;
  await edit(search, "extra-8");
  expect(checks()).toHaveLength(1);
  expect(checks()[0]?.checked).toBe(true);
  await edit(search, "   ");
  expect(checks()).toHaveLength(11);
  await edit(search, "extra-8");
  await act(async () => checks()[0]?.click());
  await act(async () => button("Save").click());
  expect(
    state.rpc.mock.calls.filter(([procedure]) => procedure === "models/connect").at(-1)?.[1],
  ).toMatchObject({
    credentialId: "connection-a",
    expectedRevision: 7,
    modelId: "model-a",
    enabledModelIds: ids.filter((id) => id !== "model-a" && id !== "extra-8"),
  });
});

it("shows and selects a legacy Azure connection through the catalog alias while saving its original identity", async () => {
  const legacy = {
    id: "azure-legacy",
    provider: "azure-openai-responses",
    label: "Old Azure",
    hasKey: true,
    isDefault: true,
    modelId: "azure-model",
    connectionRevision: 7,
  };
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((procedure: string, input: unknown) => {
    if (procedure === "me")
      return Promise.resolve({
        userId: "user-1",
        spaceId: "space-1",
        defaultProvider: legacy.provider,
        defaultModel: legacy.modelId,
      });
    if (procedure === "models/list")
      return Promise.resolve([
        {
          provider: "azure",
          providerName: "Azure",
          id: "azure-model",
          label: "Azure model",
          auth: "api-key",
          billing: "API",
        },
      ]);
    if (procedure === "models/credentials") return Promise.resolve([legacy]);
    return normal(procedure, input);
  });
  await act(async () => root.render(<Models />));
  const providerRow = button("AzureAzure model");
  expect(providerRow.previousElementSibling?.textContent).toBe("Connected");
  expect(providerRow.getAttribute("aria-pressed")).toBe("true");
  await act(async () => providerRow.click());
  expect(providerRow.getAttribute("aria-pressed")).toBe("true");
  const key = container.querySelector<HTMLInputElement>('input[aria-label="API key"]')!;
  await edit(key, "synthetic-azure-replacement");
  await act(async () => button("Replace API key").click());
  expect(
    state.rpc.mock.calls.filter(([procedure]) => procedure === "models/connect").at(-1)?.[1],
  ).toMatchObject({
    provider: legacy.provider,
    credentialId: legacy.id,
    expectedRevision: 7,
    modelId: "azure-model",
  });
});

function modelSettingsPanel() {
  const panel = container.querySelector<HTMLElement>('[data-testid="model-settings-panel"]');
  if (!panel) throw new Error("Missing model settings panel");
  return panel;
}
function modelSettingsButton(label: string) {
  const found = [...modelSettingsPanel().querySelectorAll("button")].find(
    (entry) => entry.textContent === label || entry.getAttribute("aria-label") === label,
  );
  if (!found) throw new Error(`Missing model settings action: ${label}`);
  return found;
}
function modelSettingsOutput() {
  const field = modelSettingsPanel().querySelector<HTMLInputElement>(
    'input[aria-label="Maximum output tokens"]',
  );
  if (!field) throw new Error("Missing model output field");
  return field;
}

it("keeps reordered backup drafts current after saving model settings", async () => {
  const normal = state.rpc.getMockImplementation()!;
  let revision = 7;
  state.rpc.mockImplementation(async (procedure: string, input: unknown) => {
    if (procedure === "models/credentials")
      return [
        { ...credential, connectionRevision: revision },
        {
          ...credential,
          id: "connection-b",
          label: "Other",
          isDefault: false,
          connectionRevision: revision === 7 ? 3 : 11,
        },
      ];
    if (procedure === "models/backups")
      return [
        { provider: "openai-compatible", modelId: "model-a", modelCredentialId: "connection-a" },
        { provider: "openai-compatible", modelId: "model-b", modelCredentialId: "connection-a" },
        { provider: "openai-compatible", modelId: "model-a", modelCredentialId: "connection-b" },
      ];
    if (procedure === "models/saveModelSettings") {
      revision = 9;
      return { ok: true };
    }
    if (procedure === "models/setBackups") return input;
    return normal(procedure, input);
  });
  await act(async () => root.render(<Models />));
  await act(async () =>
    button("Move Server · https://models.example.test/v1 · model-a down").click(),
  );
  await act(async () => modelSettingsButton("Advanced").click());
  await edit(modelSettingsOutput(), "2048");
  await act(async () => modelSettingsButton("Save").click());
  expect(modelSettingsPanel().textContent).toContain("Saved.");
  await act(async () => button("Save backups").click());
  expect(state.rpc.mock.calls.find(([name]) => name === "models/setBackups")?.[1]).toEqual([
    {
      provider: "openai-compatible",
      modelId: "model-b",
      modelCredentialId: "connection-a",
      expectedRevision: 9,
    },
    {
      provider: "openai-compatible",
      modelId: "model-a",
      modelCredentialId: "connection-a",
      expectedRevision: 9,
    },
    {
      provider: "openai-compatible",
      modelId: "model-a",
      modelCredentialId: "connection-b",
      expectedRevision: 3,
    },
  ]);
  expect(state.rpc.mock.calls.filter(([name]) => name === "models/backups")).toHaveLength(1);
});

it.each(["save", "reset"] as const)(
  "keeps the native non-default compatible model selected after settings %s",
  async (action) => {
    const normal = state.rpc.getMockImplementation()!;
    let saved: Record<string, Record<string, unknown>> = {
      "model-a": { maxTokens: 1024 },
      "model-b": { maxTokens: 512 },
    };
    state.rpc.mockImplementation(async (procedure: string, input: unknown) => {
      if (procedure === "models/credentials") return [{ ...credential, modelSettings: saved }];
      if (procedure === "models/saveModelSettings") {
        const request = input as { modelId: string; settings: Record<string, unknown> };
        saved = { ...saved, [request.modelId]: request.settings };
        return { ok: true };
      }
      return normal(procedure, input);
    });
    await act(async () => root.render(<Models />));
    await chooseServerModel("model-b");
    await act(async () => modelSettingsButton("Advanced").click());
    expect(modelSettingsOutput().value).toBe("512");
    if (action === "save") await edit(modelSettingsOutput(), "2048");
    await act(async () =>
      modelSettingsButton(action === "save" ? "Save" : "Reset to defaults").click(),
    );
    expect(serverPicker().value).toBe("model-b");
    expect(modelSettingsOutput().value).toBe(action === "save" ? "2048" : "");
    expect(modelSettingsPanel().textContent).toContain("Saved.");
    expect(saved["model-a"]).toEqual({ maxTokens: 1024 });
    expect(credential.modelId).toBe("model-a");
    expect(state.rpc.mock.calls.filter(([name]) => name === "models/connect")).toHaveLength(0);
    expect(state.rpc.mock.calls.filter(([name]) => name === "models/setDefault")).toHaveLength(0);
  },
);

it("keeps native per-model drafts on failure, reloads saved values, and resets only that model", async () => {
  const normal = state.rpc.getMockImplementation()!;
  let saved: Record<string, Record<string, unknown>> = { "model-b": { maxTokens: 512 } };
  let fail = true;
  state.rpc.mockImplementation(async (procedure: string, input: unknown) => {
    if (procedure === "models/credentials")
      return [{ ...credential, modelSettings: saved, thinkingLevel: "low" }];
    if (procedure === "models/saveModelSettings") {
      if (fail) throw new Error("Synthetic settings failure");
      const request = input as { modelId: string; settings: Record<string, unknown> };
      saved = { ...saved, [request.modelId]: request.settings };
      return { ok: true };
    }
    return normal(procedure, input);
  });
  await act(async () => root.render(<Models />));
  expect(modelSettingsPanel().textContent).toContain("Default");
  expect(modelSettingsPanel().querySelector("input")).toBeNull();
  await act(async () => modelSettingsButton("Advanced").click());
  await edit(
    modelSettingsPanel().querySelector<HTMLInputElement>('input[aria-label="Context limit"]')!,
    "64000",
  );
  await edit(modelSettingsOutput(), "2048");
  await act(async () => modelSettingsButton("Save").click());
  expect(modelSettingsPanel().textContent).toContain("Synthetic settings failure");
  expect(modelSettingsOutput().value).toBe("2048");
  fail = false;
  await act(async () => modelSettingsButton("Save").click());
  expect(modelSettingsPanel().textContent).toContain("Saved.");
  expect(modelSettingsOutput().value).toBe("2048");
  expect(modelSettingsPanel().textContent).toContain("Adjusted");
  const save = state.rpc.mock.calls.filter(([name]) => name === "models/saveModelSettings").at(-1);
  expect(save?.[1]).toMatchObject({
    credentialId: "connection-a",
    modelId: "model-a",
    settings: { contextWindow: 64000, maxTokens: 2048 },
  });
  expect(save?.[2]).toMatchObject({ requestContext: { spaceId: "space-1", sessionGeneration: 0 } });
  await act(async () => modelSettingsButton("Reset to defaults").click());
  expect(saved).toEqual({ "model-a": {}, "model-b": { maxTokens: 512 } });
  expect(modelSettingsOutput().value).toBe("");
  expect(state.rpc.mock.calls.filter(([name]) => name === "models/connect")).toHaveLength(0);
});

it("keeps the native draft when saved settings cannot be read back", async () => {
  const normal = state.rpc.getMockImplementation()!;
  let saved = false;
  state.rpc.mockImplementation(async (procedure: string, input: unknown) => {
    if (procedure === "models/saveModelSettings") {
      saved = true;
      return { ok: true };
    }
    if (procedure === "models/credentials" && saved)
      throw new Error("Synthetic settings read failure");
    return normal(procedure, input);
  });
  await act(async () => root.render(<Models />));
  await act(async () => modelSettingsButton("Advanced").click());
  await edit(modelSettingsOutput(), "2048");
  await act(async () => modelSettingsButton("Save").click());
  expect(modelSettingsPanel().textContent).not.toContain("Saved.");
  expect(modelSettingsOutput().value).toBe("2048");
  expect(container.textContent).toContain("Synthetic settings read failure");
});

function useCatalogConnection() {
  const normal = state.rpc.getMockImplementation()!;
  const connection = { ...credential, provider: "anthropic", maxTokens: 1024 };
  state.rpc.mockImplementation(async (procedure: string, input: unknown) => {
    if (procedure === "me")
      return {
        userId: "user-1",
        spaceId: "space-1",
        defaultProvider: "anthropic",
        defaultModel: "model-a",
      };
    if (procedure === "models/list")
      return ["model-a", "model-b"].map((id) => ({
        provider: "anthropic",
        providerName: "Anthropic",
        id,
        label: id,
        billing: "API key",
        auth: "api-key",
        contextWindow: 64000,
        maxTokens: 4096,
      }));
    if (procedure === "models/credentials") return [connection];
    return normal(procedure, input);
  });
  return state.rpc.getMockImplementation()!;
}

it("keeps a staged older model visible while folding and searching the native catalog", async () => {
  const normal = useCatalogConnection();
  state.rpc.mockImplementation(async (procedure: string, input: unknown) => {
    const result = await normal(procedure, input);
    if (procedure !== "models/list") return result;
    return [
      { ...result[0], releaseDate: "2020-01-01" },
      { ...result[1], releaseDate: new Date().toISOString().slice(0, 10) },
      { ...result[1], id: "undated", label: "undated" },
    ];
  });
  await act(async () => root.render(<Models />));
  expect(button("model-a").getAttribute("aria-pressed")).toBe("true");
  expect(container.textContent).not.toContain("undated");
  await act(async () => button("Show more").click());
  expect(container.textContent).toContain("Release date unknown");
  await act(async () => button("Show less").click());
  const search = container.querySelector<HTMLInputElement>('input[aria-label="Search models"]')!;
  await edit(search, "undated");
  expect(button("model-a").getAttribute("aria-pressed")).toBe("true");
  await act(async () => button("undated").click());
  await edit(search, "");
  expect(button("undated").getAttribute("aria-pressed")).toBe("true");
  expect(state.rpc.mock.calls.some(([method]) => method === "models/connect")).toBe(false);
});

it("exposes only per-model advanced settings for a connected catalog model", async () => {
  useCatalogConnection();
  await act(async () => root.render(<Models />));
  expect(
    [...container.querySelectorAll("button")].filter((item) =>
      item.textContent?.startsWith("Advanced"),
    ),
  ).toHaveLength(1);
});

it.each(["save", "read"] as const)(
  "keeps a newer catalog model selection during an earlier settings %s",
  async (phase) => {
    const normal = useCatalogConnection();
    const saving = deferred<{ ok: true }>();
    const reading = deferred<unknown>();
    let submitted = false;
    state.rpc.mockImplementation((procedure: string, input: unknown) => {
      if (procedure === "models/saveModelSettings") {
        submitted = true;
        return phase === "save" ? saving.promise : Promise.resolve({ ok: true });
      }
      if (phase === "read" && submitted && procedure === "models/credentials")
        return reading.promise;
      return normal(procedure, input);
    });
    await act(async () => root.render(<Models />));
    await act(async () => modelSettingsButton("Advanced").click());
    await edit(modelSettingsOutput(), "2048");
    await act(async () => modelSettingsButton("Save").click());
    await act(async () => button("model-b").click());
    expect(button("model-b").getAttribute("aria-pressed")).toBe("true");
    await act(async () => {
      if (phase === "save") saving.resolve({ ok: true });
      else
        reading.resolve([
          {
            ...credential,
            provider: "anthropic",
            modelSettings: { "model-a": { maxTokens: 2048 } },
          },
        ]);
    });
    expect(button("model-b").getAttribute("aria-pressed")).toBe("true");
  },
);

it("retains the native draft if another connection edit skips the save readback", async () => {
  const normal = state.rpc.getMockImplementation()!;
  const saving = deferred<{ ok: true }>();
  state.rpc.mockImplementation((procedure: string, input: unknown) =>
    procedure === "models/saveModelSettings" ? saving.promise : normal(procedure, input),
  );
  await act(async () => root.render(<Models />));
  await act(async () => modelSettingsButton("Advanced").click());
  await edit(modelSettingsOutput(), "2048");
  await act(async () => modelSettingsButton("Save").click());
  await edit(baseUrl(), "http://127.0.0.1:8099/v1");
  await act(async () => saving.resolve({ ok: true }));
  expect(modelSettingsPanel().textContent).not.toContain("Saved.");
  expect(modelSettingsOutput().value).toBe("2048");
});

it("retains the native draft when another refresh supersedes its readback", async () => {
  const normal = state.rpc.getMockImplementation()!;
  const reading = deferred<unknown>();
  const replacing = deferred<unknown>();
  let saved = false;
  let reads = 0;
  state.rpc.mockImplementation((procedure: string, input: unknown) => {
    if (procedure === "models/saveModelSettings") {
      saved = true;
      return Promise.resolve({ ok: true });
    }
    if (procedure === "models/credentials")
      return saved
        ? ++reads === 1
          ? reading.promise
          : replacing.promise
        : Promise.resolve([{ ...credential, isDefault: false }]);
    if (procedure === "models/setDefault") return Promise.resolve(undefined);
    return normal(procedure, input);
  });
  await act(async () => root.render(<Models />));
  await act(async () => modelSettingsButton("Advanced").click());
  await edit(modelSettingsOutput(), "2048");
  await act(async () => modelSettingsButton("Save").click());
  await act(async () => button("Use this model").click());
  expect(reads).toBe(2);
  await act(async () =>
    reading.resolve([{ ...credential, modelSettings: { "model-a": { maxTokens: 2048 } } }]),
  );
  await act(async () => replacing.reject(new Error("Synthetic replacement read failure")));
  expect(modelSettingsPanel().textContent).not.toContain("Saved.");
  expect(modelSettingsOutput().value).toBe("2048");
  expect(modelSettingsPanel().textContent).toContain("Could not load model settings");
});

it.each([false, true])(
  "saves native model-enabled effort (protocol change %s)",
  async (changeProtocol) => {
    const saved = {
      ...credential,
      reasoning: false,
      thinkingLevel: "low",
      modelSettings: { "model-a": { reasoning: true }, "model-b": { reasoning: false } },
    };
    const normal = state.rpc.getMockImplementation()!;
    state.rpc.mockImplementation((procedure, input) =>
      procedure === "models/credentials" ? Promise.resolve([saved]) : normal(procedure, input),
    );
    await act(async () => root.render(<Models />));
    await act(async () => button("Reasoning effort").click());
    const menu = vi.mocked(presentMessageActionSheet).mock.calls.at(-1)?.[0];
    await act(async () => menu?.actions.find((entry) => entry.text === "High")?.onPress());
    if (changeProtocol) {
      await act(async () => button("API protocol").click());
      const protocol = vi.mocked(presentMessageActionSheet).mock.calls.at(-1)?.[0];
      await act(async () =>
        protocol?.actions.find((entry) => entry.text === "Responses")?.onPress(),
      );
      expect(button("API protocol").textContent).toContain("Responses");
    }
    const save = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) =>
        item.textContent === "Save" && !item.closest('[data-testid="model-settings-panel"]'),
    )!;
    expect(save.disabled).toBe(false);
    await act(async () => save.click());
    expect(
      state.rpc.mock.calls.filter(([procedure]) => procedure === "models/connect").at(-1)?.[1],
    ).toMatchObject({ credentialId: "connection-a", reasoning: false, thinkingLevel: "high" });
    expect(saved.modelSettings["model-b"].reasoning).toBe(false);
  },
);

it.each(["save", "reset"] as const)(
  "preserves native retained effort when model settings %s hides thinking before the connection save",
  async (action) => {
    let saved = {
      ...credential,
      reasoning: true,
      thinkingLevel: "high",
      modelSettings: { "model-a": { reasoning: true } as Record<string, unknown> },
    };
    const normal = state.rpc.getMockImplementation()!;
    state.rpc.mockImplementation(async (procedure, input) => {
      if (procedure === "models/credentials") return [saved];
      if (procedure === "models/saveModelSettings") {
        const request = input as { settings: Record<string, unknown> };
        saved = { ...saved, modelSettings: { "model-a": request.settings } };
        return { ok: true };
      }
      return normal(procedure, input);
    });
    await act(async () => root.render(<Models />));
    button("Reasoning effort");
    await act(async () => modelSettingsButton("Advanced").click());
    if (action === "save")
      await act(async () =>
        modelSettingsPanel()
          .querySelector<HTMLInputElement>('input[aria-label="Supports thinking"]')!
          .click(),
      );
    await act(async () =>
      modelSettingsButton(action === "save" ? "Save" : "Reset to defaults").click(),
    );
    expect(modelSettingsPanel().textContent).toContain("Saved.");
    expect(container.querySelector('button[aria-label="Reasoning effort"]')).toBeNull();
    expect(container.textContent).not.toContain("Thinking: High");
    const save = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) =>
        item.textContent === "Save" && !item.closest('[data-testid="model-settings-panel"]'),
    )!;
    expect(save.disabled).toBe(false);
    await act(async () => save.click());
    const request = state.rpc.mock.calls
      .filter(([procedure]) => procedure === "models/connect")
      .at(-1)?.[1];
    expect(request).toMatchObject({ credentialId: "connection-a", modelId: "model-a" });
    expect(Object.hasOwn(request as object, "thinkingLevel")).toBe(false);
  },
);

it("preserves native dormant effort when saving a reasoning-disabled connection", async () => {
  const saved = {
    ...credential,
    reasoning: true,
    thinkingLevel: "low",
    modelSettings: { "model-a": { reasoning: false } },
  };
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation((procedure, input) =>
    procedure === "models/credentials" ? Promise.resolve([saved]) : normal(procedure, input),
  );
  await act(async () => root.render(<Models />));
  const save = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => item.textContent === "Save" && !item.closest('[data-testid="model-settings-panel"]'),
  )!;
  expect(save.disabled).toBe(false);
  await act(async () => save.click());
  const request = state.rpc.mock.calls
    .filter(([procedure]) => procedure === "models/connect")
    .at(-1)?.[1];
  expect(request).toMatchObject({ credentialId: "connection-a" });
  expect(Object.hasOwn(request as object, "thinkingLevel")).toBe(false);
  expect(saved.thinkingLevel).toBe("low");
});

it.each([false, true])(
  "reveals the native retained effort after enabling reasoning (protocol change %s)",
  async (changeProtocol) => {
    let saved = {
      ...credential,
      thinkingLevel: "high",
      modelSettings: { "model-a": { reasoning: false } as Record<string, unknown> },
    };
    const normal = state.rpc.getMockImplementation()!;
    state.rpc.mockImplementation(async (procedure, input) => {
      if (procedure === "models/credentials") return [saved];
      if (procedure === "models/saveModelSettings") {
        saved = {
          ...saved,
          modelSettings: { "model-a": (input as { settings: Record<string, unknown> }).settings },
        };
        return { ok: true };
      }
      return normal(procedure, input);
    });
    await act(async () => root.render(<Models />));
    if (changeProtocol) {
      await act(async () => button("API protocol").click());
      const menu = vi.mocked(presentMessageActionSheet).mock.calls.at(-1)?.[0];
      await act(async () => menu?.actions.find((entry) => entry.text === "Responses")?.onPress());
    }
    await act(async () => modelSettingsButton("Advanced").click());
    await act(async () =>
      modelSettingsPanel()
        .querySelector<HTMLInputElement>('input[aria-label="Supports thinking"]')!
        .click(),
    );
    await act(async () => modelSettingsButton("Save").click());
    expect(button("Reasoning effort").textContent).toContain("High");
    const save = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) =>
        item.textContent === "Save" && !item.closest('[data-testid="model-settings-panel"]'),
    )!;
    await act(async () => save.click());
    expect(
      state.rpc.mock.calls.filter(([name]) => name === "models/connect").at(-1)?.[1],
    ).toMatchObject({ thinkingLevel: "high" });
  },
);

it("keeps the native committed revision when a settings readback supersedes the connection readback", async () => {
  const normal = state.rpc.getMockImplementation()!;
  const reading = deferred<(typeof credential)[]>();
  let reads = 0;
  state.rpc.mockImplementation(async (procedure, input) => {
    if (procedure === "models/credentials") {
      reads++;
      if (reads === 2) return reading.promise;
      return [{ ...credential, connectionRevision: reads === 1 ? 7 : 8 }];
    }
    if (procedure === "models/connect") return { ...credential, connectionRevision: 8 };
    if (procedure === "models/saveModelSettings") return { ok: true };
    return normal(procedure, input);
  });
  await act(async () => root.render(<Models />));
  const save = () =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) =>
        item.textContent === "Save" && !item.closest('[data-testid="model-settings-panel"]'),
    )!;
  await act(async () => save().click());
  expect(reads).toBe(2);
  expect(
    state.rpc.mock.calls.filter(([name]) => name === "models/connect").at(-1)?.[1],
  ).toMatchObject({ expectedRevision: 7 });
  await act(async () => modelSettingsButton("Advanced").click());
  await edit(modelSettingsOutput(), "2048");
  await act(async () => modelSettingsButton("Save").click());
  expect(reads).toBe(3);
  expect(modelSettingsPanel().textContent).toContain("Saved.");
  await act(async () => reading.resolve([{ ...credential, connectionRevision: 8 }]));
  await act(async () => save().click());
  expect(state.rpc.mock.calls.filter(([name]) => name === "models/connect")).toHaveLength(2);
  expect(
    state.rpc.mock.calls.filter(([name]) => name === "models/connect").at(-1)?.[1],
  ).toMatchObject({ expectedRevision: 8 });
});

it.each([false, true])("tests subscription model (directory: %s)", async (dynamic) => {
  const saved = {
    id: "fixture-subscription",
    provider: "openai-codex",
    label: "ChatGPT Plus/Pro",
    hasKey: false,
    authKind: "oauth",
    modelId: dynamic ? "fixture-directory-chat" : "gpt-6.2-sol",
    connectionRevision: 7,
  };
  const normal = state.rpc.getMockImplementation()!;
  const outcomes = ["auth", "model", "unavailable", "subscription_limit", "accepted"];
  const catalogEntry = {
    provider: saved.provider,
    providerName: saved.label,
    id: "gpt-6.2-sol",
    label: "GPT-6.2 Sol",
    auth: "oauth",
    billing: "Subscription",
    signIn: "device-code",
    subscription: true,
    inferenceProbe: true,
  };
  state.rpc.mockImplementation(async (procedure: string, input: unknown) => {
    if (procedure === "me")
      return {
        userId: "user-1",
        spaceId: "space-1",
        defaultProvider: saved.provider,
        defaultModel: saved.modelId,
        defaultModelCredentialId: saved.id,
      };
    if (procedure === "models/list") return [catalogEntry];
    if (procedure === "models/credentials")
      return [
        dynamic
          ? {
              ...saved,
              connectionCatalogModels: [
                { ...catalogEntry, id: saved.modelId, label: saved.modelId },
              ],
            }
          : saved,
      ];
    if (procedure === "models/probeInference") return { status: outcomes.shift() };
    return normal(procedure, input);
  });
  await act(async () => root.render(<Models />));
  expect(state.rpc.mock.calls.some(([name]) => name === "models/probeInference")).toBe(false);
  expect(container.textContent).toContain("Testing may count toward your subscription usage.");
  for (const message of [
    "Sign in again to test this model.",
    "This account cannot use the selected model.",
    "Could not verify this model.",
    "Your subscription usage limit was reached.",
    "The model replied.",
  ]) {
    await act(async () => button("Test model").click());
    expect(container.textContent).toContain(message);
  }
  const attempts = state.rpc.mock.calls.filter(([name]) => name === "models/probeInference");
  expect(attempts.map(([, input]) => input)).toEqual(
    Array.from({ length: 5 }, () => ({
      provider: saved.provider,
      modelId: saved.modelId,
      credentialId: saved.id,
      expectedRevision: 7,
    })),
  );
  expect(AccessibilityInfo.announceForAccessibility).toHaveBeenCalledWith("The model replied.");
});

it("checks a saved API key without exposing it to the editor", async () => {
  const saved = {
    id: "owned-key",
    provider: "openai",
    label: "OpenAI",
    hasKey: true,
    isDefault: true,
    authKind: "api_key",
    modelId: "fixture-chat",
    connectionRevision: 7,
    providerListedModelIds: ["fixture-listed-chat"],
  };
  let readback: Promise<(typeof saved)[]> | undefined;
  let probe: Promise<{ models: string[]; catalogUpdated?: true }> | undefined;
  let connectionChanged = false;
  const normal = state.rpc.getMockImplementation()!;
  state.rpc.mockImplementation(async (procedure: string, input: unknown) => {
    if (procedure === "me")
      return {
        userId: "user-1",
        spaceId: "space-1",
        defaultProvider: saved.provider,
        defaultModel: saved.modelId,
      };
    if (procedure === "models/list")
      return [
        {
          provider: saved.provider,
          providerName: "OpenAI",
          id: saved.modelId,
          label: "Example Chat",
          auth: "api-key",
          billing: "API",
          catalogProbe: true,
          savedCatalogProbe: true,
          inferenceProbe: true,
        },
        {
          provider: saved.provider,
          providerName: "OpenAI",
          id: "fixture-listed-chat",
          label: "Listed Chat",
          auth: "api-key",
          billing: "API",
          catalogProbe: true,
          savedCatalogProbe: true,
        },
      ];
    if (procedure === "models/credentials") {
      const credentials = await (readback ?? [saved]);
      if ((input as { includeProviderCatalog?: boolean }).includeProviderCatalog)
        return credentials;
      return credentials.map(({ providerListedModelIds: _listed, ...rest }) => rest);
    }
    if (procedure === "models/probeCatalog") return probe ?? { models: [saved.modelId] };
    if (procedure === "models/probeInference") {
      if (connectionChanged) throw new Error("Model connection changed. Reload and try again.");
      return { status: Object.hasOwn(input as object, "apiKey") ? "auth" : "accepted" };
    }
    return normal(procedure, input);
  });
  await act(async () => root.render(<Models />));
  expect(
    button("Listed Chat").compareDocumentPosition(button("Example Chat")) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(button("Example Chat").getAttribute("aria-pressed")).toBe("true");
  const key = container.querySelector<HTMLInputElement>('input[aria-label="API key"]');
  expect(key?.value).toBe("");
  const check = button("Check models");
  expect(check.disabled).toBe(false);
  await act(async () => check.click());
  expect(
    state.rpc.mock.calls.find(([procedure]) => procedure === "models/probeCatalog")?.[1],
  ).toEqual({
    provider: "openai",
    credentialId: saved.id,
    expectedRevision: 7,
  });
  expect(container.textContent).toContain("Model listed by the provider.");
  expect(key?.value).toBe("");

  saved.connectionRevision++;
  await act(async () => {
    state.blur?.();
    state.blur = state.focus?.();
  });
  expect(container.textContent).not.toContain("Model listed by the provider.");
  await act(async () => button("Check models").click());
  expect(
    state.rpc.mock.calls.filter(([procedure]) => procedure === "models/probeCatalog").at(-1)?.[1],
  ).toMatchObject({ expectedRevision: 8 });

  const nextConnection = deferred<(typeof saved)[]>();
  const lateResult = deferred<{ models: string[] }>();
  readback = nextConnection.promise;
  probe = lateResult.promise;
  await act(async () => {
    state.blur?.();
    state.blur = state.focus?.();
  });
  await act(async () => button("Check models").click());
  const checks = state.rpc.mock.calls.filter(([procedure]) => procedure === "models/probeCatalog");
  expect(checks).toHaveLength(3);
  expect(checks.at(-1)?.[1]).toMatchObject({ expectedRevision: 8 });
  await act(async () => nextConnection.resolve([{ ...saved, connectionRevision: 9 }]));
  await act(async () => lateResult.reject(new Error("Old connection changed")));
  expect(container.textContent).not.toContain("Old connection changed");
  expect(container.textContent).not.toContain("Model listed by the provider.");

  const obsoleteReadback = deferred<(typeof saved)[]>();
  readback = obsoleteReadback.promise;
  await act(async () => {
    state.blur?.();
    state.blur = state.focus?.();
  });
  readback = Promise.resolve([{ ...saved, connectionRevision: 9 }]);
  await act(async () => {
    state.blur?.();
    state.blur = state.focus?.();
  });
  const currentProbe = deferred<{ models: string[]; catalogUpdated?: true }>();
  probe = currentProbe.promise;
  await act(async () => button("Check models").click());
  expect(
    state.rpc.mock.calls.filter(([procedure]) => procedure === "models/probeCatalog").at(-1)?.[1],
  ).toMatchObject({ expectedRevision: 9 });
  await act(async () => obsoleteReadback.reject(new Error("Superseded refresh failed")));
  await act(async () => currentProbe.resolve({ models: [saved.modelId], catalogUpdated: true }));
  expect(container.textContent).not.toContain("Superseded refresh failed");
  expect(container.textContent).toContain("Model listed by the provider.");

  const failedReadback = deferred<(typeof saved)[]>();
  readback = failedReadback.promise;
  await act(async () => button("Check models").click());
  await act(async () => failedReadback.reject(new Error("Connection read failed")));
  expect(container.textContent).toContain("Could not load model settings");
  expect(container.textContent).not.toContain("Model listed by the provider.");
  expect(container.textContent).not.toContain("Model connection changed. Check models again.");

  const rotatedConnection = deferred<(typeof saved)[]>();
  readback = rotatedConnection.promise;
  probe = Promise.resolve({ models: [saved.modelId], catalogUpdated: true });
  await act(async () => button("Check models").click());
  expect(button("Testing…").disabled).toBe(true);
  await act(async () => rotatedConnection.resolve([{ ...saved, connectionRevision: 10 }]));
  expect(container.textContent).not.toContain("Model listed by the provider.");
  expect(container.textContent).toContain("Model connection changed. Check models again.");
  await act(async () => button("Check models").click());
  expect(
    state.rpc.mock.calls.filter(([procedure]) => procedure === "models/probeCatalog").at(-1)?.[1],
  ).toMatchObject({ credentialId: saved.id, expectedRevision: 10 });
  expect(container.textContent).toContain("Model listed by the provider.");
  expect(container.textContent).not.toContain("Model connection changed. Check models again.");

  expect(
    state.rpc.mock.calls.filter(([procedure]) => procedure === "models/probeInference"),
  ).toEqual([]);
  await act(async () => button("Test model").click());
  expect(container.textContent).toContain("The model accepted the test request.");
  const savedInference = state.rpc.mock.calls.find(([name]) => name === "models/probeInference");
  expect(savedInference?.[1]).toEqual({
    provider: saved.provider,
    modelId: saved.modelId,
    credentialId: saved.id,
    expectedRevision: 10,
  });
  expect(savedInference?.[2]).toMatchObject({
    timeoutMs: MODEL_INFERENCE_PROBE_TIMEOUT_MS + 5_000,
  });

  connectionChanged = true;
  await act(async () => resetI18nForTests("zh-CN"));
  await act(async () => button("测试模型").click());
  expect(container.textContent).toContain("模型连接已更改，请重新加载后重试。");
  expect(container.textContent).not.toContain("The model accepted the test request.");
  connectionChanged = false;
  await act(async () => resetI18nForTests("en"));

  await edit(key!, "fixture-draft-inference-key");
  await act(async () => button("Test model").click());
  expect(container.textContent).toContain("rejected the API key");
  expect(key?.value).toBe("fixture-draft-inference-key");
  expect(
    state.rpc.mock.calls.filter(([procedure]) => procedure === "models/probeInference").at(-1)?.[1],
  ).toEqual({
    provider: saved.provider,
    modelId: saved.modelId,
    apiKey: "fixture-draft-inference-key",
  });
});

it.each([
  { provider: "openai", providerName: "OpenAI", inferenceStatus: "rate", dynamic: false },
  { provider: "openai", providerName: "OpenAI", inferenceStatus: "accepted", dynamic: true },
  { provider: "openrouter", providerName: "OpenRouter", inferenceStatus: "rate", dynamic: false },
  {
    provider: "openrouter",
    providerName: "OpenRouter",
    inferenceStatus: "accepted",
    dynamic: true,
  },
  { provider: "groq", providerName: "Groq", inferenceStatus: "rate", dynamic: false },
  { provider: "anthropic", providerName: "Anthropic", inferenceStatus: "rate", dynamic: false },
  { provider: "anthropic", providerName: "Anthropic", inferenceStatus: "accepted", dynamic: true },
  { provider: "google", providerName: "Google", inferenceStatus: "accepted", dynamic: true },
  { provider: "xai", providerName: "xAI", inferenceStatus: "rate", dynamic: false },
  { provider: "deepseek", providerName: "DeepSeek", inferenceStatus: "rate", dynamic: false },
] as const)(
  "checks a $providerName replacement key and keeps the $inferenceStatus write receipt",
  async ({ provider, providerName, inferenceStatus, dynamic }) => {
    const directoryPrefixes: Partial<Record<typeof provider, string>> = {
      anthropic: "claude",
      google: "gemini",
      openrouter: "fixture-vendor/chat",
    };
    const directoryPrefix = directoryPrefixes[provider] ?? "gpt";
    const directoryModelId = `${directoryPrefix}-fixture-directory-model`;
    const saved = {
      id: "fixture-model-connection",
      provider,
      label: providerName,
      hasKey: true,
      isDefault: true,
      authKind: "api_key",
      modelId: dynamic ? directoryModelId : "fixture-chat",
      connectionRevision: 7,
      ...(dynamic
        ? {
            savedModelDirectory: { confirmationRequired: true, notListed: true },
            providerCatalogInferenceProbe: "replacement",
          }
        : {}),
    };
    let refuse = true;
    let failReadback = false;
    const normal = state.rpc.getMockImplementation()!;
    state.rpc.mockImplementation(async (procedure: string, input: unknown) => {
      if (procedure === "me")
        return {
          userId: "user-1",
          spaceId: "space-1",
          defaultProvider: saved.provider,
          defaultModel: saved.modelId,
        };
      if (procedure === "models/credentials") {
        if (failReadback) throw new Error("Fixture credential read failed");
        return [saved];
      }
      if (procedure === "models/list")
        return [
          {
            provider: saved.provider,
            providerName,
            id: "fixture-chat",
            label: "Example Chat",
            auth: "api-key",
            billing: "API",
            catalogProbe: true,
            savedCatalogProbe: true,
            inferenceProbe: true,
          },
        ];
      if (procedure === "models/connect") {
        if (refuse)
          throw Object.assign(new Error("A fixture rejection."), {
            data: { inferenceStatus: "auth" },
          });
        saved.connectionRevision += 1;
        failReadback = true;
        return { ...saved, inferenceStatus };
      }
      if (procedure === "models/probeInference") return { status: "accepted" };
      return normal(procedure, input);
    });
    await act(async () => root.render(<Models />));
    const disclosure = "Connecting sends one test request that may incur usage charges.";
    expect(container.textContent).not.toContain(disclosure);
    if (dynamic) expect(container.textContent).not.toContain("Test model");
    if (provider === "anthropic" && !dynamic) {
      expect(container.textContent).toContain("Check models");
      await act(async () => button("Test model").click());
      expect(container.textContent).toContain("The model accepted the test request.");
      expect(state.rpc.mock.calls.find(([name]) => name === "models/probeInference")?.[1]).toEqual({
        provider,
        modelId: saved.modelId,
        credentialId: saved.id,
        expectedRevision: 7,
      });
    }
    const key = container.querySelector<HTMLInputElement>('input[aria-label="API key"]')!;
    await edit(key, "fixture-connect-replacement-key");
    expect(container.textContent).toContain(disclosure);
    if (dynamic) {
      await act(async () => button("Test model").click());
      expect(container.textContent).toContain("The model accepted the test request.");
      expect(
        state.rpc.mock.calls.find(([name]) => name === "models/probeInference")?.[1],
      ).toMatchObject({
        provider: saved.provider,
        modelId: saved.modelId,
        credentialId: saved.id,
        expectedRevision: 7,
        apiKey: "fixture-connect-replacement-key",
      });
    }
    await act(async () => {
      const replace = button("Replace API key");
      replace.click();
      replace.click();
    });
    expect(container.textContent).toContain("rejected the API key");
    expect(key.value).toBe("fixture-connect-replacement-key");
    const calls = () => state.rpc.mock.calls.filter(([name]) => name === "models/connect");
    expect(calls()).toHaveLength(1);
    expect(calls()[0]?.[1]).toMatchObject({
      credentialId: saved.id,
      expectedRevision: 7,
      apiKey: "fixture-connect-replacement-key",
      modelId: saved.modelId,
      verifyInference: true,
    });
    expect(calls()[0]?.[2]).toMatchObject({
      timeoutMs:
        MODEL_INFERENCE_PROBE_TIMEOUT_MS + (dynamic ? MODEL_DIRECTORY_PROBE_TIMEOUT_MS : 0) + 5_000,
    });
    refuse = false;
    await act(async () => button("Replace API key").click());
    expect(container.textContent).toContain(
      inferenceStatus === "rate"
        ? "Saved. Your model provider is rate limiting requests."
        : "Saved. Could not load model settings",
    );
    expect(container.textContent).toContain("Could not load model settings");
    expect(container.textContent).not.toContain(disclosure);
    expect(key.value).toBe("");
    expect(calls()).toHaveLength(2);
  },
);

it("configures Space image generation model and per-model compatible image protocol on mobile", async () => {
  const normal = state.rpc.getMockImplementation()!;
  let currentChoice: {
    provider: string;
    modelId: string;
    modelCredentialId: string;
  } | null = null;
  state.rpc.mockImplementation(async (procedure: string, input: unknown, options?: unknown) => {
    if (procedure === "models/imageModelSettings") {
      return {
        choice: currentChoice,
        options: [
          {
            provider: "openai",
            providerName: "OpenAI",
            modelId: "gpt-image-2",
            modelLabel: "GPT Image 2",
            credentialId: "cred-openai-img",
            connectionLabel: "Studio Key",
            revision: 4,
          },
        ],
      };
    }
    if (procedure === "models/setImageModel") {
      const payload = input as {
        choice: {
          provider: string;
          modelId: string;
          modelCredentialId: string;
          expectedRevision: number;
        } | null;
      };
      currentChoice = payload.choice
        ? {
            provider: payload.choice.provider,
            modelId: payload.choice.modelId,
            modelCredentialId: payload.choice.modelCredentialId,
          }
        : null;
      return { ok: true };
    }
    if (procedure === "models/saveModelSettings") {
      return { ...credential, connectionRevision: 8 };
    }
    return normal(procedure, input, options);
  });

  await act(async () => root.render(<Models />));

  // 1. Space-level Image generation picker
  const spaceImagePicker = container.querySelector<HTMLSelectElement>(
    '[data-testid="image-model-settings-rows"] select[aria-label="Image generation"]',
  );
  expect(spaceImagePicker).not.toBeNull();
  const gptImageOption = [...spaceImagePicker!.options].find(
    (opt) => opt.text === "OpenAI · GPT Image 2",
  );
  expect(gptImageOption).toBeDefined();
  await act(async () => {
    spaceImagePicker!.value = gptImageOption!.value;
    spaceImagePicker!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(state.rpc).toHaveBeenCalledWith("models/setImageModel", {
    choice: {
      provider: "openai",
      modelId: "gpt-image-2",
      modelCredentialId: "cred-openai-img",
      expectedRevision: 4,
    },
  });

  // 2. Per-model OpenAI-compatible protocol picker ("", "images-api", "chat-completions")
  const panelToggle = [
    ...container.querySelectorAll<HTMLButtonElement>('[data-testid="model-settings-panel"] button'),
  ].find((btn) => btn.getAttribute("aria-label") === "Advanced");
  expect(panelToggle).toBeDefined();
  await act(async () => panelToggle!.click());

  const protocolPicker = container.querySelector<HTMLSelectElement>(
    '[data-testid="model-settings-panel"] select[aria-label="Image generation"]',
  );
  expect(protocolPicker).not.toBeNull();
  expect([...protocolPicker!.options].map((o) => o.text)).toEqual([
    "Not an image model",
    "Images API (/v1/images)",
    "Chat multimodal (/v1/chat/completions)",
  ]);
  await act(async () => {
    protocolPicker!.value = "chat-completions";
    protocolPicker!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const panelSaveBtn = [
    ...container.querySelectorAll<HTMLButtonElement>('[data-testid="model-settings-panel"] button'),
  ].find((btn) => btn.textContent === "Save");
  expect(panelSaveBtn).toBeDefined();
  await act(async () => panelSaveBtn!.click());
  expect(state.rpc).toHaveBeenCalledWith(
    "models/saveModelSettings",
    expect.objectContaining({
      credentialId: credential.id,
      modelId: "model-a",
      settings: expect.objectContaining({
        imageGeneration: "chat-completions",
      }),
    }),
    expect.objectContaining({
      requestContext: expect.any(Object),
    }),
  );
});

it("searches folded entries in the mobile sheet and returns the exact connection key", async () => {
  const choose = vi.fn();
  const close = vi.fn();
  const models = Array.from({ length: 14 }, (_, i) => ({
    id: `key-${i}`,
    modelId: `model-${i}`,
    label: `Model ${i}`,
  }));
  await act(async () =>
    root.render(
      <ModelPickerSheet
        label="Model"
        value="key-13"
        models={models}
        onChange={choose}
        onClose={close}
      />,
    ),
  );
  expect(backupAction("Model 13").getAttribute("aria-pressed")).toBe("true");
  expect(container.textContent).not.toContain("Model 11");
  const search = container.querySelector<HTMLInputElement>('input[aria-label="Search models"]')!;
  await edit(search, "model-11");
  expect(container.textContent).toContain("Release date unknown");
  await act(async () => backupAction("Model 11").click());
  expect(choose).toHaveBeenCalledWith("key-11");
  expect(close).toHaveBeenCalledOnce();
});
