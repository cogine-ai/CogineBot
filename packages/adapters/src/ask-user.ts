import { Type } from "@earendil-works/pi-ai";
import { askUserActions, MAX_ASK_USER_QUESTIONS } from "@rakazo/core";

const MAX_QUESTION_LENGTH = 240;
const MAX_OPTION_LENGTH = 80;

export function askUserParameters() {
  const question = Type.String({ minLength: 1, maxLength: MAX_QUESTION_LENGTH });
  const options = Type.Array(Type.String({ minLength: 1, maxLength: MAX_OPTION_LENGTH }), {
    minItems: 2,
    maxItems: 4,
    uniqueItems: true,
  });
  const multiple = Type.Optional(Type.Boolean());
  return Type.Object({
    question: Type.Optional(question),
    options: Type.Optional(options),
    multiple,
    questions: Type.Optional(
      Type.Array(Type.Object({ question, options, multiple }), {
        minItems: 2,
        maxItems: MAX_ASK_USER_QUESTIONS,
      }),
    ),
  });
}

function askQuestion(args: Record<string, unknown>, index?: number) {
  const text = typeof args.question === "string" ? args.question.trim() : "";
  const options = Array.isArray(args.options)
    ? args.options.map((option: unknown) => (typeof option === "string" ? option.trim() : ""))
    : [];
  if (!text || text.length > MAX_QUESTION_LENGTH)
    throw new Error("ask_user requires a non-empty question of up to 240 characters");
  if (
    options.length < 2 ||
    options.length > 4 ||
    options.some((option) => !option || option.length > MAX_OPTION_LENGTH) ||
    new Set(options).size !== options.length
  ) {
    throw new Error("ask_user requires two to four unique, non-empty options");
  }
  if (args.multiple !== undefined && typeof args.multiple !== "boolean")
    throw new Error("ask_user multiple must be a boolean");
  return { text, actions: askUserActions(options, args.multiple === true, index) };
}

export function askUserQuestions(args: Record<string, unknown>) {
  if (args.questions === undefined) return askQuestion(args);
  if (args.question !== undefined || args.options !== undefined || args.multiple !== undefined)
    throw new Error("ask_user accepts questions or question and options");
  if (
    !Array.isArray(args.questions) ||
    args.questions.length < 2 ||
    args.questions.length > MAX_ASK_USER_QUESTIONS
  ) {
    throw new Error("ask_user questions requires two to four questions");
  }
  const [first, ...additionalQuestions] = args.questions.map((question: unknown, index) => {
    if (!question || typeof question !== "object" || Array.isArray(question))
      throw new Error("ask_user requires a question and options for each entry");
    return askQuestion(question as Record<string, unknown>, index);
  });
  return { ...first!, additionalQuestions };
}
