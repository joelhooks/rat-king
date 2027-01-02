import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { literalPrompt } from "./prompt.ts";
import type { PromptInput } from "./prompt.ts";

export const AskAimedAtCc = Schema.Struct({
  cc: Schema.Array(Schema.String),
  name: Schema.String,
  snippet: Schema.String,
  to: Schema.String,
});

export type AskAimedAtCcValue = typeof AskAimedAtCc.Type;

export interface Addressing {
  readonly cc: readonly string[];
  readonly texts: readonly string[];
  readonly to: string;
}

export interface LintInput {
  readonly body: Option.Option<string>;
  readonly ccOnPurpose: boolean | undefined;
  readonly kind: string | undefined;
  readonly names: readonly string[];
  readonly summary: string | undefined;
}

export interface FixParams {
  readonly action: "ask" | "send";
  readonly cc: readonly string[];
  readonly message: string;
  readonly summary: string;
  readonly to: string;
}

export interface RefusalInput {
  readonly action: string;
  readonly addressed: AskAimedAtCcValue;
  readonly call: (params: FixParams | { readonly action: "list" }) => string;
}

const SNIPPET_MAX = 60;

const rowPart = (name: string) => name.slice(name.lastIndexOf("/") + 1);

const forms = (name: string) =>
  Arr.dedupe([name.toLowerCase(), rowPart(name).toLowerCase()]);

const escaped = (text: string) =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

const END = String.raw`(?![\w/-])`;

const ASK_LINE = String.raw`^(?:[^\S\n\r\u2028\u2029]|[>*_-])*(?:asked of you:|ask for|question for)\s*(?::\s*)?@?`;

const patterns = (form: string) => [
  new RegExp(String.raw`(?<![\w/@-])@${escaped(form)}${END}`, "iu"),
  new RegExp(`${ASK_LINE}${escaped(form)}${END}`, "imu"),
];

const snippetAt = (text: string, index: number) => {
  const start = text.lastIndexOf("\n", index) + 1;
  const end = text.indexOf("\n", index);
  const line = text.slice(start, end === -1 ? text.length : end).trim();

  if (line.length <= SNIPPET_MAX) {
    return line;
  }

  const from = Math.max(0, line.length - SNIPPET_MAX);
  const offset = Math.min(from, Math.max(0, index - start - 20));

  return line.slice(offset, offset + SNIPPET_MAX);
};

const firstMatch = (texts: readonly string[], form: string) =>
  Arr.findFirst(texts, (text) =>
    Arr.findFirst(patterns(form), (pattern) =>
      Option.map(Option.fromNullishOr(pattern.exec(text)), (found) =>
        snippetAt(text, found.index)
      )
    )
  );

export const ccAddressed = (
  input: Addressing
): Option.Option<AskAimedAtCcValue> => {
  const primary = forms(input.to);

  return Arr.findFirst(input.cc, (name) =>
    Option.map(
      Arr.findFirst(
        forms(name).filter((form) => !primary.includes(form)),
        (form) => firstMatch(input.texts, form)
      ),
      (snippet) => ({ cc: input.cc, name, snippet, to: input.to })
    )
  );
};

export const ccLint = (input: LintInput) => {
  const [to, ...cc] = input.names;

  if (
    to === undefined ||
    Option.isNone(input.body) ||
    input.kind === "data" ||
    input.ccOnPurpose === true
  ) {
    return Option.none<AskAimedAtCcValue>();
  }

  return ccAddressed({
    cc,
    texts: [input.body.value, input.summary ?? ""],
    to,
  });
};

const FYI =
  /^\s*(?:fyi|for your information|for awareness|heads[ -]up|no action (?:needed|required))\b[ .,;:—-]*/iu;

const REQUEST =
  /\?|(?:^|[.!;:\n])[^\S\n]*(?:[-*][^\S\n]*)?(?:please|(?:can|could|would|will) you|ack|approve|check|confirm|deploy|investigate|review|reply|send|update|verify)\b/iu;

const STATUS_LEAD =
  /^(?:update:\s*|(?:deploy|update|check)\s+(?:finished|passed|failed|completed)\b(?=\s*(?:[.!;:\n]|$)))/iu;

const asksForAction = (text: string) => {
  const lead = FYI.exec(text);

  return REQUEST.test(
    lead === null ? text : text.slice(lead[0].length).replace(STATUS_LEAD, "")
  );
};

export const fyiHint = (input: {
  readonly body: string;
  readonly summary?: string | undefined;
  readonly to: string;
}) => {
  const texts = [input.summary ?? "", input.body];

  return texts.some((text) => FYI.test(text)) &&
    !texts.some(asksForAction) &&
    forms(input.to).every((form) => Option.isNone(firstMatch(texts, form)))
    ? "This reads like an FYI. Next time use cc for context or quiet for a direct message that should not start a turn."
    : undefined;
};

const NO_ACTION =
  /\bno (?:action|answer|reply|response) (?:is )?(?:needed|required|expected)\b/iu;

export const quietHint = (input: {
  readonly body: string;
  readonly summary?: string | undefined;
  readonly to: string;
}) => {
  const texts = [input.summary ?? "", input.body].map((text) =>
    text.replaceAll(/https?:\/\/\S+/gu, "")
  );

  return !texts.some((text) => NO_ACTION.test(text)) &&
    texts.some((text) => asksForAction(text.replace(STATUS_LEAD, "")))
    ? `You sent this quiet, so it does not wake ${input.to}, but it reads like it asks for something. If ${input.to} must act, follow up without quiet.`
    : undefined;
};

const NO_ANSWER =
  /\bno (?:action|answer|reply|response|need to (?:answer|reply))\b|\b(?:answer|reply|report|write) only (?:if|when)\b|\bonly (?:answer|reply|report|write) (?:if|when)\b|\b(?:do not|don['’]t|needn['’]t) (?:need to )?(?:answer|reply)\b|\bnothing (?:for you )?to (?:answer|do)\b/iu;

const NOT_OWN_WORDS =
  /https?:\/\/\S+|`[^`\n]{0,400}`|"[^"\n]{0,400}"|“[^”\n]{0,400}”|^[^\S\n\r\u2028\u2029]*>.*$/gmu;

const SENTENCE = /[^.!?]+[.!?]*/gu;

const hasTwoWords = (text: string) =>
  text
    .split(/\p{L}+/u)
    .slice(1, -1)
    .some((gap) => /\s/u.test(gap));

const WORD = /[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu;

const MAY_I = /^(?:may|shall|can|should) (?:i|we)\b/iu;

const OPENS_A_QUESTION =
  /^(?:can|could|would|will|do|did|are|have|may|is|does|which|what|when|where|who|how|should|shall)\b/iu;

const YOU = /\byou(?:rs?)?\b/iu;

const WORDS_BEFORE = 3;

const asksReader = (sentence: string) =>
  [...sentence.matchAll(WORD)]
    .slice(0, WORDS_BEFORE + 1)
    .map(({ index }) => sentence.slice(index))
    .some(
      (rest) =>
        MAY_I.test(rest) || (OPENS_A_QUESTION.test(rest) && YOU.test(rest))
    );

const ASKS_BACK =
  /\bplease (?:\p{L}+ )?(?:(?:tell|send|give|show) me|let me know|confirm|reply|answer)\b|\blet me know (?:whether|which|what|how|who|by|your)\b/iu;

const ONLY_IN_SOME_CASE =
  /\b(?:if|when|once|unless|until|as soon as|in case|should|before|after)\b/iu;

const wantsAnswer = (sentence: string) =>
  sentence.endsWith("?")
    ? asksReader(sentence)
    : ASKS_BACK.test(sentence) && !ONLY_IN_SOME_CASE.test(sentence);

const sentencesOf = (text: string) =>
  (text.match(SENTENCE) ?? []).filter(hasTwoWords);

const READ_MAX = 20_000;

export const askHint = (input: {
  readonly body: string;
  readonly summary?: string | undefined;
}) => {
  const body = input.body.slice(0, READ_MAX);
  const summary = (input.summary ?? "").slice(0, READ_MAX);

  const lines = body
    .replaceAll(NOT_OWN_WORDS, "")
    .split(/[\n\r\u2028\u2029]/u)
    .filter(hasTwoWords);

  const prominent = [
    ...sentencesOf(summary.replaceAll(NOT_OWN_WORDS, "")),
    ...lines.flatMap((line) => sentencesOf(line).slice(0, 1)),
    ...sentencesOf(lines.at(-1) ?? "").slice(-1),
  ];

  return !NO_ANSWER.test(summary) &&
    !NO_ANSWER.test(body) &&
    prominent.flatMap((sentence) => sentence.split(":")).some(wantsAnswer)
    ? "This reads like a request. A send isn't tracked; use ask if you need an answer."
    : undefined;
};

const ccWhy = (addressed: AskAimedAtCcValue) =>
  `you sent to ${addressed.to} with ${addressed.name} in cc, and the text addresses ${addressed.name} (${addressed.snippet}), so ${addressed.name} would get a quiet copy and not wake.`;

export const ccRefusal = (addressed: AskAimedAtCcValue) =>
  `AskAimedAtCc: ${ccWhy(addressed)}`;

export const fixParams = (
  action: string,
  addressed: AskAimedAtCcValue
): FixParams => ({
  action: action === "ask" ? "ask" : "send",
  cc: [addressed.to, ...addressed.cc.filter((name) => name !== addressed.name)],
  message: "...",
  summary: "...",
  to: addressed.name,
});

export const ccRefusalFields = (input: RefusalInput): PromptInput => {
  const { name } = input.addressed;

  return {
    accepted: `${name} in to, or ccOnPurpose: true.`,
    debug: `${input.call({ action: "list" })} shows names; ${name}'s own wake level is its business. Send with ccOnPurpose: true if a quiet copy is what you meant.`,
    fix: `${input.call(fixParams(input.action, input.addressed))} with ${name} moved into to and ${input.addressed.to} moved into cc; put back your own summary and message.`,
    tag: "AskAimedAtCc",
    why: ccWhy(input.addressed),
  };
};

export const ccRefusalPrompt = (input: RefusalInput) =>
  literalPrompt(ccRefusalFields(input));
