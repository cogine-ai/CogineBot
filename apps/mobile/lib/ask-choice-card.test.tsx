// @vitest-environment jsdom

import { askUserActions } from "@rakazo/core";
import type { ReactNode } from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChoiceAskCard } from "../components/thread/AskBlock";

vi.mock("@expo/ui", () => ({
  Host: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Column: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Checkbox: ({
    label,
    value,
    disabled,
    onValueChange,
  }: {
    label: string;
    value: boolean;
    disabled: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <input
      type="checkbox"
      aria-label={label}
      checked={value}
      disabled={disabled}
      onChange={(event) => onValueChange(event.currentTarget.checked)}
    />
  ),
}));
vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  StyleSheet: { create: (styles: object) => styles },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  TextInput: ({
    accessibilityLabel,
    autoFocus,
    onChangeText,
    ref,
    value,
  }: {
    accessibilityLabel: string;
    autoFocus: boolean;
    onChangeText: (text: string) => void;
    ref: React.Ref<HTMLInputElement>;
    value: string;
  }) =>
    createElement("input", {
      "aria-label": accessibilityLabel,
      autoFocus,
      ref,
      value,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
        onChangeText(event.currentTarget.value),
    }),
}));
vi.mock("./native", () => ({
  useMobileTokens: () => ({}),
  useResolvedAppearance: () => "light",
}));
vi.mock("../components/AskActions", () => ({ AskActions: () => null }));
vi.mock("../components/approval-details", () => ({ ApprovalDetails: () => null }));
vi.mock("../components/website-login-sheet", () => ({ WebsiteLoginSheet: () => null }));
vi.mock("../components/native-action-button", () => ({
  NativeActionButton: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled: boolean;
    onPress: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function renderCard(multiple: boolean) {
  const onAnswer = vi.fn().mockResolvedValue(undefined);
  await act(async () =>
    root.render(
      <ChoiceAskCard
        ask={{
          kind: "ask",
          text: "Which cities?",
          actions: askUserActions(["Berlin", "Seoul", "Toronto"], multiple),
        }}
        canAnswer
        onAnswer={onAnswer}
      />,
    ),
  );
  return onAnswer;
}

function button(label: string) {
  const match = [...container.querySelectorAll("button")].find(
    (element) => element.textContent === label,
  );
  if (!match) throw new Error(`Missing button: ${label}`);
  return match;
}

it("confirms all checked choices in card order", async () => {
  const onAnswer = await renderCard(true);
  const confirm = button("Confirm");
  const checkbox = (label: string) =>
    container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  expect(confirm.disabled).toBe(true);
  await act(async () => checkbox("Toronto").click());
  await act(async () => checkbox("Berlin").click());
  await act(async () => checkbox("Seoul").click());
  await act(async () => checkbox("Seoul").click());
  expect(onAnswer).not.toHaveBeenCalled();
  await act(async () => confirm.click());
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith("choice-multiple-1,choice-multiple-3");
});

it.each([false, true])("reveals and submits a custom answer (multiple %s)", async (multiple) => {
  const onAnswer = await renderCard(multiple);
  await act(async () => button("Other, I’ll answer").click());
  const answer = container.querySelector<HTMLInputElement>('input[aria-label="Answer"]')!;
  expect(document.activeElement).toBe(answer);
  const send = button("Send answer");
  expect(send.disabled).toBe(true);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      answer,
      "  Please use Kyoto instead.  ",
    );
    answer.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => send.click());
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith("choice-text:Please use Kyoto instead.");
});
