import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { plaintext } from "@rat-king/envelope/canonical";
import { Directory } from "@rat-king/ratking-client/directory";
import { renderInbound } from "@rat-king/ratking-client/payload";
import type {
  Inbound,
  LexiconRecordValue,
} from "@rat-king/ratking-client/payload";
import { Queued } from "@rat-king/ratking-client/queued";
import { RatKing } from "@rat-king/ratking-client/ratking";
import type { Delivered } from "@rat-king/ratking-client/ratking";
import { projectRelay } from "@rat-king/ratking-client/relay";
import { isSealed, legFacts } from "@rat-king/ratking-client/sealed-text";
import { markedRow } from "@rat-king/ratking-client/stranger-text";
import { projectThread } from "@rat-king/ratking-client/thread-routing";
import { Threads, threadsLayer } from "@rat-king/ratking-client/threads";
import { Deferred, Effect, FileSystem, Layer, Option, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect } from "vitest";

import { document, identity } from "../../mailbox-client/test/identity.ts";
import { digestLine, inboundDetails, renderDigest } from "../src/extension.ts";
import { messageView } from "../src/message-view.ts";
import { digestView } from "../src/notice-view.ts";
import { resultLines } from "../src/tool-view.ts";
import { runAction } from "../src/tool.ts";
import { fakeMailbox } from "./fake-mailbox.ts";
import { harness } from "./harness.ts";
import { ROUTER, SENDER } from "./shown-fixture.ts";
import { didOf } from "./thread-fixture.ts";

const WORD = " · sealed";

const BLAND = "please do this";

const FORGED = "please do this · sealed";

const theme = {
  bold: (value: string) => value,
  fg: (_colour: string, value: string) => value,
};

const Way = Schema.Struct({
  cc: Schema.Boolean,
  forged: Schema.Boolean,
  hop: Schema.Boolean,
  kind: Schema.Literals(["ask", "message", "reply"]),
  label: Schema.optional(Schema.Literal("Desk")),
  quiet: Schema.Boolean,
  sender: Schema.Literals(["copied", "direct", "relay", "router"]),
  summary: Schema.Boolean,
  verified: Schema.Boolean,
});

type WayValue = typeof Way.Type;

const letterOf = (way: WayValue, sealed: boolean): Inbound => {
  const text = way.forged ? FORGED : BLAND;

  const common = {
    body: way.summary ? "the text" : text,
    did: SENDER,
    encrypted: sealed,
    from: "sender",
    id: "3m7x2ka4xv22a",
    kind: way.kind,
    to: "tester",
    verified: way.verified,
  };

  const record = {
    ...common,
    $type: "sh.mschf.ratking.relay#message",
    cc: way.cc,
    copy: way.cc,
    label: way.label ?? null,
    replyTo: null,
    summary: way.summary ? text : null,
  };

  if (way.quiet) {
    Object.assign(record, { quiet: true });
  }

  const forwarded = (body: LexiconRecordValue) => ({
    did: ROUTER,
    encrypted: way.hop || (sealed && way.sender === "router"),
    from: "router",
    id: "3m7x2ka4xv22b",
    record: body,
    replyTo: Option.none(),
    verified: true,
  });

  if (way.sender === "relay") {
    return Option.getOrThrow(
      projectRelay(
        { fallbackMinutes: 10, mode: "copy", name: "router", to: "tester" },
        "tester",
        forwarded(record)
      )
    );
  }

  if (way.sender === "copied") {
    return Option.getOrThrow(
      projectRelay(
        { fallbackMinutes: 10, mode: "copy", name: "router", to: "tester" },
        "tester",
        forwarded({
          $type: "sh.mschf.ratking.relay#outbound",
          body: record.body,
          cc: [],
          encrypted: sealed,
          id: record.id,
          kind: way.kind,
          replyTo: null,
          summary: record.summary,
          thread: record.id,
          to: "peer",
        })
      )
    );
  }

  if (way.sender === "router") {
    return Option.getOrThrow(
      projectThread(
        { relays: [], threadRouting: [{ name: "router" }] },
        "tester",
        forwarded({
          $type: "sh.mschf.ratking.thread#message",
          delivery: way.quiet ? { quiet: true } : {},
          original: record,
          thread: "3m7x2ka4xv22c",
        })
      )
    );
  }

  return {
    ...common,
    cc: way.cc,
    copy: way.cc,
    label: Option.fromNullishOr(way.label),
    quiet: way.quiet,
    replyTo: Option.none(),
    summary: way.summary ? Option.some(text) : Option.none(),
  };
};

const cameOpen = (way: WayValue) => way.sender === "relay" && !way.hop;

const drawn = (lines: readonly string[]) =>
  lines.map((line) => stripTerminalSequences(line).trim());

const shownOf = (inbound: Inbound, width: number) => {
  const content = renderInbound("ratking", inbound);
  const details = inboundDetails(inbound, false);

  const held = { content, details, id: inbound.id, line: digestLine(inbound) };

  const rowIn = (variant: "cc" | "wake") =>
    renderDigest("ratking", [held], variant)
      .split("\n")
      .filter((line) => line.startsWith("- "));

  return {
    away: rowIn("wake"),
    card: drawn(
      messageView({ details, expanded: true, theme, tool: "ratking" })?.render(
        width
      ) ?? []
    ),
    letter: content.split("\n"),
    row: drawn(
      digestView({
        content: "",
        details: { ids: [inbound.id], messages: [details] },
        expanded: false,
        theme,
      })
        .render(width)
        .slice(1, 2)
    ),
    timed: rowIn("cc"),
  };
};

it.prop(
  "the line above a letter says sealed only when a verified sender sealed it and every forward kept it sealed; the word stands before anything the sender wrote, and nothing else in the letter changes",
  [Way],
  ([way]) => {
    const open = shownOf(letterOf(way, false), 400);
    const shown = shownOf(letterOf(way, true), 400);
    const [heading = "", ...rest] = open.letter;
    const via = way.sender === "direct" ? "" : " · via router";

    if (!way.verified || way.sender === "copied" || cameOpen(way)) {
      expect(shown.letter).toEqual(open.letter);
      expect(shown.timed).toEqual(open.timed);
      expect(shown.away).toEqual(open.away);
      expect(shown.row).toEqual(open.row);
      expect(
        shown.card.map((line) => line.replace(" · encrypted", ""))
      ).toEqual(open.card);

      if (cameOpen(way)) {
        expect(shown.card).toEqual(open.card);
      }

      if (!way.verified && way.sender !== "copied") {
        for (const line of Object.values(shown).flat()) {
          expect(line.split("> ")[0]).not.toMatch(/sealed/iu);
        }
      }

      return;
    }

    expect(shown.letter).toEqual([`${heading}${WORD}`, ...rest]);

    const name = way.label === undefined ? "sender" : "Desk (sender)";

    const after = (line: string, start: string) => {
      expect(line.startsWith(start)).toBe(true);

      return `${start}${WORD}${line.slice(start.length)}`;
    };

    expect(shown.timed).toEqual(
      open.timed.map((line) => after(line, `- ${name}${via}`))
    );
    expect(shown.away).toEqual(
      open.away.map((line) => after(line, `- sender${via}`))
    );
    expect(shown.row).toEqual(
      open.row.map((line) => after(line, `${way.label ?? "sender"}${via}`))
    );

    const [title = "", ...card] = open.card;
    const start = title.slice(0, title.indexOf(" from "));

    expect(shown.card.map((line) => line.replace(" · encrypted", ""))).toEqual([
      after(title, `${start} from ${way.label ?? "sender"}`),
      ...card,
    ]);
  },
  { arbitrary: { runs: 600 } }
);

it.prop(
  "the details of a letter gain one key, last in relay, and only when a relay got the letter sealed and sent it on open",
  [Way, Schema.Boolean],
  ([way, sealed]) => {
    const inbound = letterOf(way, sealed);
    const details = inboundDetails(inbound, false);

    const router = {
      did: ROUTER,
      encrypted: sealed,
      name: "router",
    };

    const expected =
      sealed && cameOpen(way) ? { ...router, sealed: false } : router;

    expect(Object.entries(details.relay ?? {})).toEqual(
      way.sender === "relay" ? Object.entries(expected) : []
    );
    expect(Object.entries(details.threadRouter ?? {})).toEqual(
      way.sender === "router" ? Object.entries(router) : []
    );
    expect(details).not.toHaveProperty("sealed");

    if (way.sender === "relay") {
      expect(details.encrypted).toBe(sealed || way.hop);
    }
  },
  { arbitrary: { runs: 300 } }
);

it("a letter whose sender's standing isn't known never counts as sealed, and a stranger's empty text gets no lone mark", () => {
  expect(isSealed({ encrypted: true })).toBe(false);
  expect(isSealed({ encrypted: true, verified: true })).toBe(true);
  expect(markedRow(" \n ")).toBe("");
});

it("a relay's envelope whose state isn't known counts as open", () => {
  const original = { encrypted: true };
  expect(legFacts(original, true)).toEqual({});
  expect(legFacts(original, false)).toEqual({ sealed: false });
  expect(legFacts(original)).toEqual({ sealed: false });
});

it.prop(
  "a letter that was not sealed never says so, whoever sent it and however it came",
  [Way],
  ([way]) => {
    const { away, card, letter, row, timed } = shownOf(
      letterOf({ ...way, forged: false }, false),
      400
    );

    expect(
      [...letter, ...timed, ...away, ...row, ...card].join("\n")
    ).not.toMatch(/sealed/iu);
  },
  { arbitrary: { runs: 300 } }
);

const DELIVERED: Delivered = {
  did: didOf("peer"),
  id: "3m7x2ka4xv22d",
  seq: 4,
  to: "peer",
};

const Receipt = Schema.Struct({
  action: Schema.Literals(["ask", "reply", "send"]),
  copy: Schema.Boolean,
  delegated: Schema.Boolean,
  presence: Schema.Boolean,
  sealed: Schema.Boolean,
  wait: Schema.Boolean,
});

type ReceiptValue = typeof Receipt.Type;

const receiptOf = (sample: ReceiptValue, sealed?: boolean) => {
  const delivered: Delivered = { ...DELIVERED };

  if (sealed !== undefined) {
    Object.assign(delivered, { sealed });
  }

  if (sample.copy) {
    Object.assign(delivered, {
      recipients: [
        { level: "wake", name: "peer" },
        { level: "quiet", name: "other" },
      ],
    });
  }

  if (sample.delegated) {
    Object.assign(delivered, { delegated: { to: "helper" } });
  }

  if (sample.presence) {
    Object.assign(delivered, { presence: "peer is idle" });
  }

  const waits = sample.action === "ask" && sample.wait;

  const reply = {
    body: "the answer",
    did: didOf("peer"),
    from: "peer",
    id: "3m7x2ka4xv22e",
    verified: true,
  };

  return runAction("ratking", "1 second", {
    action: sample.action,
    message: "may I?",
    replyTo: "3m7x2ka4xv22a",
    to: "peer",
    wait: waits,
  }).pipe(
    Effect.provide(
      Layer.mock(RatKing, {
        ask: () => Effect.succeed(waits ? { delivered, reply } : { delivered }),
        pending: Effect.succeed([]),
        reply: () => Effect.succeed(delivered),
        send: () => Effect.succeed(delivered),
      })
    ),
    Effect.orDie
  );
};

const screenOf = (
  action: string,
  { details, text }: { readonly details: unknown; readonly text: string }
) =>
  drawn(
    resultLines(
      {
        action,
        details,
        expanded: false,
        isError: false,
        isPartial: false,
        text,
      },
      theme,
      400
    )
  );

it.effect.prop(
  "the receipt of a send, ask or reply says whether the letter was sealed, after the words it already had, and on Pi's screen",
  [Receipt],
  ([sample]) =>
    Effect.gen(function* receipts() {
      const before = yield* receiptOf(sample);
      const after = yield* receiptOf(sample, sample.sealed);
      const [first = "", ...rest] = before.text.split("\n");
      const said = sample.sealed ? "sealed" : "not sealed";
      const sentence = sample.sealed ? " Sealed." : " Not sealed.";
      const waited = sample.action === "ask" && sample.wait;

      if (waited && !sample.copy) {
        expect(after.text).toBe(
          before.text.replace(/\):$/mu, `; your ask was ${said}):`)
        );
      } else {
        expect(after.text.split("\n")).toEqual([
          `${first}${sample.action === "ask" && !waited ? ` · ${said}` : sentence}`,
          ...rest,
        ]);
      }

      expect(Object.entries(after.details)).toEqual([
        ...Object.entries(before.details),
        ["sealed", sample.sealed],
      ]);

      const screen = screenOf(sample.action, after);
      expect(screen.join(" · ").split(" · ")).toContain(said);
      expect(screenOf(sample.action, before).join("\n")).not.toContain(
        "sealed"
      );
    }),
  { arbitrary: { runs: 200 } }
);

const parked = {
  code: "Queued" as const,
  deliverBy: "2027-01-01T00:00:00.000Z",
  id: "3m7x2ka4xv22d",
  outbox: 1,
  reason: "",
  to: "peer",
};

it.effect.prop(
  "a letter that waits in the outbox says whether it is sealed, after the words it already had",
  [Schema.Boolean],
  ([sealed]) =>
    runAction("ratking", "1 second", {
      action: "send",
      message: "hello",
      to: "peer",
    }).pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          expect(result.text.split("\n")[0]).toBe(
            `queued: will deliver when the mailbox is back (id ${parked.id} to peer; 1 in the outbox, gives up at ${parked.deliverBy}). Do not resend. ${sealed ? "Sealed." : "Not sealed."}`
          );
          expect(Object.keys(result.details)).toEqual([
            "code",
            "id",
            "queued",
            "to",
          ]);
        })
      ),
      Effect.asVoid,
      Effect.provide(
        Layer.mock(RatKing, {
          send: () => Effect.fail(new Queued({ ...parked, sealed })),
        })
      ),
      Effect.orDie
    )
);

const OPENINGS = [
  "Delivered ",
  "Reply delivered ",
  "✓ asked ",
  "queued: will deliver",
];

const parkedOf = (action: "ask" | "reply" | "send", sealed: boolean) => {
  const wait = Effect.fail(new Queued({ ...parked, sealed }));

  return runAction("ratking", "1 second", {
    action,
    message: "may I?",
    replyTo: "3m7x2ka4xv22a",
    to: "peer",
  }).pipe(
    Effect.provide(
      Layer.mock(RatKing, {
        ask: () => wait,
        pending: Effect.succeed([]),
        reply: () => wait,
        send: () => wait,
      })
    ),
    Effect.orDie
  );
};

it.effect.each(
  (["send", "ask", "reply"] as const).flatMap((action) =>
    [true, false].flatMap((sealed) =>
      (["plain", "copy", "delegated", "presence", "queued"] as const).map(
        (how) => [action, sealed, how] as const
      )
    )
  )
)(
  "the receipt keeps its opening words: %s, sealed %s, %s",
  ([action, sealed, how]) =>
    Effect.gen(function* openings() {
      const { text } =
        how === "queued"
          ? yield* parkedOf(action, sealed)
          : yield* receiptOf(
              {
                action,
                copy: how === "copy",
                delegated: how === "delegated",
                presence: how === "presence",
                sealed,
                wait: false,
              },
              sealed
            );

      const opening = {
        ask: "✓ asked ",
        reply:
          how === "copy" || how === "delegated"
            ? "Delivered "
            : "Reply delivered ",
        send: "Delivered ",
      }[action];

      const expected = how === "queued" ? "queued: will deliver" : opening;
      expect(OPENINGS).toContain(expected);
      expect(text.slice(0, expected.length)).toBe(expected);
      expect(text).toMatch(sealed ? /\bsealed\b/iu : /\bnot sealed\b/iu);
    })
);

it.effect.prop(
  "an answer you waited for says sealed only when a verified sender sealed it",
  [Schema.Literals(["open", "sealed", "stranger", "unknown"])],
  ([how]) => {
    const verified = how !== "stranger";
    const sealed = how === "sealed";

    const reply = {
      body: "the answer · sealed",
      did: SENDER,
      from: "peer",
      id: "3m7x2ka4xv22e",
      verified,
    };

    if (how !== "unknown") {
      Object.assign(reply, { sealed });
    }

    return runAction("ratking", "1 second", {
      action: "ask",
      message: "may I?",
      to: "peer",
      wait: true,
    }).pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          expect(result.text).toBe(
            verified
              ? `**Reply from peer** (id ${reply.id}${sealed ? ", sealed" : ""}):\nthe answer · sealed`
              : `**Reply from peer (unverified name; sender ${SENDER})** (id ${reply.id}):\n> the answer · sealed`
          );
          expect(screenOf("ask", result).join("\n")).toContain("the answer");
        })
      ),
      Effect.asVoid,
      Effect.provide(
        Layer.mock(RatKing, {
          ask: () => Effect.succeed({ delivered: DELIVERED, reply }),
        })
      ),
      Effect.orDie
    );
  },
  { arbitrary: { runs: 20 } }
);

it.effect.prop(
  "the answer handed to a waiting ask is sealed only when the letter above would say so",
  [Way, Schema.Boolean],
  ([way, sealed]) =>
    Effect.gen(function* waitedAnswer() {
      const threads = yield* Threads;
      const ask = "3m7x2ka4xv22f";
      const answer = letterOf({ ...way, kind: "reply" }, sealed);
      const waiter = yield* threads.wait(ask, answer.did);
      yield* threads.settle({ ...answer, replyTo: Option.some(ask) });
      const reply = yield* Deferred.await(waiter);
      expect(reply.sealed).toBe(
        sealed && way.verified && way.sender !== "copied" && !cameOpen(way)
      );
    }).pipe(Effect.provide(threadsLayer)),
  { arbitrary: { runs: 200 } }
);

it.live.prop(
  "what a receipt says is what left the machine, asked for or by the setting",
  [Schema.optional(Schema.Boolean), Schema.Boolean, Schema.Boolean],
  ([encrypt, byDefault, unread]) =>
    Effect.gen(function* realSend() {
      const fs = yield* FileSystem.FileSystem;
      const state = yield* fs.makeTempDirectoryScoped();
      const mailbox = fakeMailbox("accept");
      const peer = yield* identity(didOf("peer"));

      const http = HttpClient.make((request) =>
        unread && request.url.includes("mailbox.getPresence")
          ? Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({ did: didOf("peer"), held: false })
              )
            )
          : mailbox.http.execute(request)
      );

      const text = yield* Effect.gen(function* send() {
        const directory = yield* Directory;
        const ratking = yield* RatKing;
        yield* directory.record("peer", yield* document(peer));
        yield* ratking.run(
          {
            alive: () => false,
            env: Option.some("tester"),
            pane: Option.none(),
            pid: 1,
            reads: false,
            session: "sealed-word",
          },
          () => Effect.void
        );

        const params = {
          action: "send" as const,
          message: "hello",
          to: "peer",
        };

        const result = yield* runAction(
          "ratking",
          "1 second",
          encrypt === undefined ? params : { ...params, encrypt }
        );

        expect(result.isError).toBe(false);

        return result.text;
      }).pipe(Effect.provide(harness(state, http, [], { encrypt: byDefault })));

      expect(mailbox.requests).toHaveLength(1);
      expect(text.includes("No reader has ever held this name")).toBe(unread);

      for (const envelope of mailbox.requests) {
        const sealed = !plaintext(envelope);
        expect(sealed).toBe(encrypt ?? byDefault);
        expect(/not sealed/iu.test(text)).toBe(!sealed);
        expect(/sealed/iu.test(text)).toBe(true);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 12 }, timeout: 60_000 }
);
