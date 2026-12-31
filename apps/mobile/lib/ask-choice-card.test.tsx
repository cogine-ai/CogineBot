// @vitest-environment jsdom

import { askUserActions } from "@rakazo/core";
import type { ReactNode } from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AskBatchCard, ChoiceAskCard, pendingChoiceMode } from "../components/thread/AskBlock";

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
  ActivityIndicator: () => null,
  Pressable: ({
    children,
    disabled,
    accessibilityState,
    onPress,
  }: {
    children: ReactNode;
    disabled: boolean;
    accessibilityState?: { selected?: boolean };
    onPress: () => void;
  }) => (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={accessibilityState?.selected}
      onClick={onPress}
    >
      {children}
    </button>
  ),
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
vi.mock("@react-native-vector-icons/ionicons", () => ({ default: () => null }));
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

it("only stretches pending ordinary choices", () => {
  const ask = {
    kind: "ask" as const,
    text: "When?",
    actions: askUserActions(["Monday", "Tuesday"], false),
  };
  expect(pendingChoiceMode(ask)).toBe("single");
  expect(pendingChoiceMode({ ...ask, status: "answered" })).toBeNull();
  expect(pendingChoiceMode({ ...ask, approvalEffectId: "effect" })).toBeNull();
  expect(pendingChoiceMode({ ...ask, input: "secret" })).toBeNull();
  expect(pendingChoiceMode({ kind: "text", text: "Hi" })).toBeNull();
});

it("sends a short choice from the row immediately and locks all choices while submitting", async () => {
  const onAnswer = await renderCard(false);
  let done!: () => void;
  onAnswer.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      done = resolve;
    }),
  );
  await act(async () => button("Seoul").click());
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith("choice-2");
  expect(button("Seoul").disabled).toBe(true);
  expect(button("Toronto").disabled).toBe(true);
  expect(button("Other, I’ll answer").disabled).toBe(true);
  await act(async () => done());
  expect(button("Berlin").disabled).toBe(false);
});

it("marks the chosen row in a batch and waits for confirmation", async () => {
  const onAnswer = vi.fn().mockResolvedValue(undefined);
  await act(async () =>
    root.render(
      <AskBatchCard
        questions={[
          { kind: "ask", text: "City?", actions: askUserActions(["Berlin", "Seoul"], false, 0) },
          { kind: "ask", text: "Day?", actions: askUserActions(["Monday", "Friday"], false, 1) },
        ]}
        canAnswer
        onAnswer={onAnswer}
        actionProps={{}}
      />,
    ),
  );
  await act(async () => button("Berlin").click());
  await act(async () => button("Seoul").click());
  expect(button("Berlin").getAttribute("aria-pressed")).toBe("false");
  expect(button("Seoul").getAttribute("aria-pressed")).toBe("true");
  expect(button("Confirm").disabled).toBe(true);
  await act(async () => button("Friday").click());
  expect(onAnswer).not.toHaveBeenCalled();
  await act(async () => button("Confirm").click());
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith(
    JSON.stringify(["ask-batch-1-choice-2", "ask-batch-2-choice-2"]),
  );
});

it("keeps the custom editor compact and restores checked options on cancel", async () => {
  const onAnswer = await renderCard(true);
  await act(async () =>
    container.querySelector<HTMLInputElement>('input[aria-label="Berlin"]')!.click(),
  );
  await act(async () => button("Other, I’ll answer").click());
  expect(container.querySelector('input[type="checkbox"]')).toBeNull();
  expect(container.querySelector('input[aria-label="Answer"]')).toBe(document.activeElement);
  await act(async () => button("Cancel").click());
  expect(container.querySelector<HTMLInputElement>('input[aria-label="Berlin"]')?.checked).toBe(
    true,
  );
  expect(container.querySelector('input[aria-label="Answer"]')).toBeNull();
  expect(onAnswer).not.toHaveBeenCalled();
  await act(async () => button("Confirm").click());
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith("choice-multiple-1");
});

const draft = {
  revision: "b".repeat(64),
  account: "Work",
  to: "team@example.test",
  subject: "Quarterly update",
  body: "First version",
};

const approval = {
  kind: "ask" as const,
  text: "Gmail",
  approvalEffectId: "effect",
  reviewMode: "screen" as const,
  actions: [
    { id: "allow", label: "Approve" },
    { id: "deny", label: "Deny" },
  ],
  status: "pending" as const,
  outgoingDraft: draft,
};

it("edits only the message, preserves it after an error and locks a submitted decision", async () => {
  const onAnswer = vi
    .fn()
    .mockRejectedValueOnce(new Error("private failure"))
    .mockResolvedValue(undefined);
  await act(async () =>
    root.render(<ChoiceAskCard ask={approval} canAnswer onAnswer={onAnswer} />),
  );
  expect(container.textContent).toContain(draft.to);
  expect(container.textContent).toContain(draft.subject);
  expect(container.textContent).toContain(draft.account);
  const edit = container.querySelector<HTMLInputElement>('input[aria-label="Message"]')!;
  expect(edit.value).toBe(draft.body);
  const send = button("Approve and send");
  const write = (body: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(edit, body);
      edit.dispatchEvent(new Event("input", { bubbles: true }));
    });
  await write("   ");
  expect(send.disabled).toBe(true);
  expect(button("Deny").disabled).toBe(false);
  await write("  Revised  ");
  await act(async () => send.click());
  expect(edit.value).toBe("  Revised  ");
  expect(container.textContent).not.toContain("private failure");
  expect(send.disabled).toBe(false);
  await act(async () => {
    send.click();
    send.click();
  });
  expect(onAnswer).toHaveBeenCalledTimes(2);
  expect(JSON.parse(onAnswer.mock.calls[1]![0])).toEqual({
    draftRevision: draft.revision,
    body: "  Revised  ",
  });
  expect(send.disabled).toBe(true);
  expect(button("Deny").disabled).toBe(true);
  const done = {
    ...approval,
    answer: "allow",
    status: "answered" as const,
    outgoingDraft: { ...draft, body: "Confirmed elsewhere" },
  };
  await act(async () =>
    root.render(<ChoiceAskCard ask={done} canAnswer={false} onAnswer={onAnswer} />),
  );
  expect(container.textContent).toContain("Confirmed elsewhere");
  expect(container.querySelector("button,input")).toBeNull();
});

it("can deny an editable send without returning the body", async () => {
  const onAnswer = vi.fn().mockResolvedValue(undefined);
  await act(async () =>
    root.render(<ChoiceAskCard ask={approval} canAnswer onAnswer={onAnswer} />),
  );
  await act(async () => button("Deny").click());
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith("deny");
});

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

it("submits one grouped reply after both questions have answers", async () => {
  const onAnswer = vi.fn().mockResolvedValue(undefined);
  await act(async () =>
    root.render(
      <AskBatchCard
        questions={[
          {
            kind: "ask",
            text: "Which city?",
            actions: askUserActions(["Berlin", "Seoul"], false, 0),
          },
          {
            kind: "ask",
            text: "Which days?",
            actions: askUserActions(["Monday", "Friday"], true, 1),
          },
        ]}
        canAnswer
        onAnswer={onAnswer}
        actionProps={{}}
      />,
    ),
  );
  const confirm = button("Confirm");
  expect(confirm.disabled).toBe(true);
  const other = [...container.querySelectorAll("button")].filter(
    ({ textContent }) => textContent === "Other, I’ll answer",
  );
  expect(other).toHaveLength(2);
  await act(async () => other[0]!.click());
  const answer = container.querySelector<HTMLInputElement>('input[aria-label="Which city?"]')!;
  expect(document.activeElement).toBe(answer);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      answer,
      "Kyoto",
    );
    answer.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(confirm.disabled).toBe(true);
  await act(async () =>
    container.querySelector<HTMLInputElement>('input[aria-label="Friday"]')!.click(),
  );
  await act(async () =>
    container.querySelector<HTMLInputElement>('input[aria-label="Monday"]')!.click(),
  );
  expect(onAnswer).not.toHaveBeenCalled();
  await act(async () => confirm.click());
  expect(onAnswer).toHaveBeenCalledExactlyOnceWith(
    JSON.stringify([
      "choice-text:Kyoto",
      "ask-batch-2-choice-multiple-1,ask-batch-2-choice-multiple-2",
    ]),
  );
});
