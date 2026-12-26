import { Option } from "effect";

import { lateLine } from "./late-line.ts";
import { formatMailField } from "./mail-field.ts";
import { formatMailList } from "./mail-list.ts";
import { mailKey } from "./shared-id.ts";

const LIMIT = 20;

const SHORT_QUESTIONS = 100;

export interface WaitingEntry {
  readonly ask: boolean;
  readonly cc: boolean;
  readonly did: string;
  readonly from: string;
  readonly id: string;
  readonly quiet: boolean;
  readonly already?: boolean;
  readonly summary?: string;
  readonly wakeReason?: string;
  readonly woke: boolean;
}

export interface WaitingList {
  readonly content: string;
  readonly messages: readonly { readonly did: string; readonly id: string }[];
  readonly triggerTurn: boolean;
}

const wakes = (entry: WaitingEntry) =>
  !entry.cc &&
  !entry.quiet &&
  entry.woke &&
  (entry.wakeReason === "to" ||
    entry.wakeReason === "reply" ||
    entry.wakeReason === "ask");

const row = (entry: WaitingEntry, now: number) => {
  const late = lateLine([entry.id], now);

  const note = [
    "Waiting",
    ...(entry.ask ? ["earlier ask"] : []),
    ...Option.toArray(late),
  ].join(" · ");

  return { ...entry, note };
};

const compactQuestions = (questions: readonly WaitingEntry[]) => {
  const groups = new Map<
    string,
    { readonly from: string; readonly ids: string[] }
  >();

  for (const { did, from, id } of questions) {
    const group = groups.get(did);

    if (group === undefined) {
      groups.set(did, { from, ids: [id] });
    } else {
      group.ids.push(id);
    }
  }

  return [...groups.values()].map(
    ({ from, ids }) =>
      `- More questions from ${formatMailField(from)} (${ids.length}): ${ids.map(formatMailField).join(", ")}`
  );
};

export const waitingList = () => {
  const seen = new Set<string>();
  const questions: WaitingEntry[] = [];
  let extraQuestions = 0;
  const direct: WaitingEntry[] = [];
  const quiet: WaitingEntry[] = [];

  const addNewestFirst = (entry: WaitingEntry) => {
    const key = mailKey(entry.did, entry.id);

    if (seen.has(key)) {
      return;
    }

    seen.add(key);

    if (entry.ask && !entry.cc) {
      if (questions.length < LIMIT + SHORT_QUESTIONS) {
        questions.push(entry);
      } else {
        extraQuestions += 1;
      }

      return;
    }

    const group = wakes(entry) ? direct : quiet;

    if (group.length < LIMIT) {
      group.push(entry);
    }
  };

  const render = (now: number, unopened = 0): WaitingList => {
    const selected = [...questions, ...direct, ...quiet].slice(0, LIMIT);
    const compact = questions.slice(LIMIT);
    const named = [...selected, ...compact];
    const other = seen.size - named.length - extraQuestions;

    const more = [
      ...compactQuestions(compact),
      ...(unopened > 0
        ? [`Could not open ${unopened}. Run ratking inbox to check.`]
        : []),
      ...(extraQuestions > 0
        ? [
            `${extraQuestions} more ${extraQuestions === 1 ? "question" : "questions"}. Run ratking inbox to see them.`,
          ]
        : []),
      ...(other > 0
        ? [`${other} more. Run ratking inbox to inspect the rest.`]
        : []),
    ].join("\n");

    return {
      content: formatMailList({
        entries: selected.map((entry) => row(entry, now)),
        heading: `Earlier mail: ${seen.size + unopened} waiting. Use ratking read with an ID for the full letter. This list does not acknowledge mail`,
        more,
        total: seen.size + unopened,
      }),
      messages: named.map(({ did, id }) => ({ did, id })),
      triggerTurn: named.some((item) => item.already !== true && wakes(item)),
    };
  };

  return { addNewestFirst, render };
};
