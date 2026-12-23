import { it } from "@effect/vitest";
import { Option, Schema } from "effect";
import { expect } from "vitest";

import { turnInbox } from "../src/wake-record.ts";

const Step = Schema.Literals([
  "stop",
  "aborted",
  "error",
  "length",
  "failed",
  "approval",
  "mailed",
  "asked",
]);

const History = Schema.Array(Step);

const outcome = (
  step: Exclude<typeof Step.Type, "mailed" | "asked">,
  reason: string
) => {
  if (step === "failed") {
    return { reason, state: "blocked" };
  }

  return step === "approval"
    ? { reason: "Pi is waiting for approval", state: "blocked" }
    : { state: "done", stopReason: step };
};

const drive = (
  history: typeof History.Type,
  sameTurn = false,
  reason = "error: Request blocked."
) => {
  const taken: { readonly content: string; readonly id: string }[] = [];
  const consumed: string[] = [];

  const inbox = turnInbox(
    {
      consume: (id) => {
        consumed.push(id);
      },
      take: ({ content, id }) => {
        taken.push({ content, id });
      },
    },
    () => "fleet/desk"
  );

  for (const [n, step] of history.entries()) {
    if (step === "mailed") {
      inbox.heard("fleet/worker");
    } else if (step === "asked") {
      inbox.addressed("fleet/worker");
    } else {
      inbox.receive(
        {
          did: "did:web:worker.example.invalid",
          from: "fleet/worker",
          id: `t${n}`,
          levers: {},
          record: {
            $type: "sh.mschf.agentgraph.turn",
            agent: "fleet/worker",
            at: "2030-01-01T00:00:00Z",
            session: "session",
            turnId: `session:${sameTurn ? 1 : n}`,
            version: "0.1",
            ...outcome(step, reason),
          },
          replyTo: Option.none(),
          verified: true,
        },
        false
      );
    }
  }

  return { consumed, taken };
};

it.prop(
  "a turn that ended in an error or at the length limit wakes the desk after any history, even when the worker mailed that turn",
  [History, Schema.Literals(["error", "length", "failed"])],
  ([history, step]) => {
    const { taken } = drive([...history, "stop", "mailed", step]);

    expect(taken.at(-1)).toEqual({
      content: `turn · fleet/worker · ${step === "failed" ? "blocked · error: Request blocked." : `done · ${step}`}`,
      id: `t${history.length + 2}`,
    });
  }
);

it.prop(
  "a reason another worker sent is shown as one clean line",
  [Schema.Literals(["\n", "\u001B[31m", "\u0007", "\r\n"])],
  ([dirt]) => {
    const { taken } = drive(["failed"], false, `error: a${dirt}b`);

    expect(taken[0]?.content).toMatch(/ · error: a ?b$/u);
  }
);

it.prop(
  "a failure still wakes after an approval wake in the same turn, and its redelivery does not",
  [Schema.Int.check(Schema.isBetween({ maximum: 4, minimum: 1 }))],
  ([copies]) => {
    const { taken } = drive(
      [
        "approval",
        "approval",
        "mailed",
        ...Array.from({ length: copies }, () => "failed" as const),
      ],
      true
    );

    expect(taken.map(({ id }) => id)).toEqual(["t0", "t3"]);
  }
);

it.prop(
  "an aborted turn is hidden exactly when a normal stop would be, and always after the worker's own mail",
  [History],
  ([history]) => {
    const ids = (last: "aborted" | "stop") =>
      drive([...history, last]).taken.map(({ id }) => id);

    expect(ids("aborted")).toEqual(ids("stop"));
    expect(drive([...history, "mailed", "aborted"]).consumed).toContain(
      `t${history.length + 1}`
    );
  }
);
