import { Verdicts } from "@rat-king/ratking-client/attend";
import { reasonOf } from "@rat-king/ratking-client/errors";
import { AgentName } from "@rat-king/ratking-client/name";
import { quoteMail } from "@rat-king/ratking-client/quoted-mail";
import {
  Inbox,
  RatKing,
  T3_PROBE_MARKER,
} from "@rat-king/ratking-client/ratking";
import type {
  HeldDelivery,
  Peeked,
  T3ProbeReader,
} from "@rat-king/ratking-client/ratking";
import {
  locateIdentitySecret,
  SecretStore,
} from "@rat-king/ratking-client/secrets";
import {
  activeSeats,
  isThreadName,
  markThreadGone,
  relayProbeEnrollment,
  ThreadId,
} from "@rat-king/ratking-client/t3-enrollment";
import type { EnrollmentValue } from "@rat-king/ratking-client/t3-enrollment";
import {
  projectionFile,
  readProbeProjection,
  t3Base,
} from "@rat-king/ratking-client/t3-projection";
import {
  Clock,
  Config,
  Console,
  Effect,
  FiberMap,
  FileSystem,
  Option,
  Queue,
  Path,
  Random,
  Schedule,
  Schema,
} from "effect";

import { clientLayer } from "./session.ts";
import {
  direct,
  judge,
  prioritySender,
  threadRefs,
  urgent,
  wakePlan,
} from "./t3-attend.ts";
import type { Judged } from "./t3-attend.ts";
import { openJournal, openJournalReadOnly } from "./t3-journal.ts";
import type { journal } from "./t3-journal.ts";
import {
  checkProbe,
  ProbeSeat,
  probeSocket,
  probeUnavailable,
} from "./t3-probe.ts";
import { mailRow, mailView } from "./t3-view.ts";
import { RelayFault, stoppedInT3, t3 } from "./t3-wake.ts";

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

const Policy = Schema.Struct({
  block: Schema.optionalKey(Schema.Array(AgentName)),
  noticeDesk: Schema.optionalKey(AgentName),
  senders: Schema.optionalKey(Schema.Unknown),
  urgentSenders: Schema.optionalKey(Schema.Array(AgentName)),
  wake: Schema.optionalKey(Schema.Literals(["on", "off"])),
});

const RelayConfig = Schema.fromJsonString(
  Schema.Struct({
    maxHoldMinutes: Schema.optionalKey(PositiveInt),
    noticeDesk: Schema.optionalKey(AgentName),
    probeSeat: Schema.optionalKey(ProbeSeat),
    probeSocket: Schema.optionalKey(Schema.NonEmptyString),
    quietMinutes: Schema.optionalKey(PositiveInt),
    threadAllowlist: Schema.optionalKey(Schema.Array(AgentName)),
    threads: Schema.optionalKey(Schema.Record(AgentName, Policy)),
    wakesPerHour: Schema.optionalKey(PositiveInt),
  })
);

const sweep = "15 seconds";

const interval = Schedule.spaced(sweep);

const alarmAfter = 3;

const strandedMargin = 15 * 60_000;

const batchTextLimit = 110_000;

const cutToFit = (text: string, id: string) =>
  `${text.slice(0, batchTextLimit).replace(/\p{Surrogate}$/u, "")}\n> [cut to fit T3; read it all with ratking read ${id}]`;

const hour = (now: number) => Math.floor(now / 3_600_000);

const day = (now: number) => Math.floor(now / 86_400_000);

const elapsed = (ms: number) => {
  const minutes = Math.floor(ms / 60_000);

  return minutes >= 60 ? `${Math.floor(minutes / 60)} h` : `${minutes} min`;
};

const inHostScope = (name: string, list: readonly string[] = []) =>
  list.length === 0 || list.includes(name);

const wakeEnabled = (config: typeof RelayConfig.Type, name: string) =>
  config.threads?.[name]?.wake !== "off" &&
  inHostScope(name, config.threadAllowlist);

const noticeDesks = (
  config: typeof RelayConfig.Type,
  name: string,
  enrolled: string | undefined
) => {
  const override = config.threads?.[name]?.noticeDesk;

  return {
    alarm: override ?? enrolled ?? config.noticeDesk,
    held: override ?? config.noticeDesk,
    stranded: config.noticeDesk ?? override ?? enrolled,
  };
};

const postable = (
  mail: { readonly verified: boolean; readonly from: string },
  block: readonly string[]
) => mail.verified && !block.includes(mail.from);

const wakeBlock = (
  bar: Effect.Success<ReturnType<ReturnType<typeof journal>["state"]>>,
  now: number,
  cap: number
) => {
  if (bar.uncertain) {
    return "uncertain";
  }

  if (bar.recent >= cap) {
    return "cap";
  }

  return now < bar.deadline ? "backoff" : undefined;
};

export const probeAdmission =
  (
    name: string,
    readConfig: Effect.Effect<typeof RelayConfig.Type, RelayFault>,
    receipts: Pick<ReturnType<typeof journal>, "state">
  ) =>
  (mail: Effect.Success<T3ProbeReader["specimen"]>, now: number) =>
    Effect.gen(function* admitProbe() {
      const config = yield* readConfig;

      if (
        !wakeEnabled(config, name) ||
        !postable(mail, config.threads?.[name]?.block ?? [])
      ) {
        return yield* new RelayFault({
          reason: "Relay policy did not admit the signed probe",
        });
      }

      const bar = yield* receipts.state(name, now);

      if (wakeBlock(bar, now, config.wakesPerHour ?? 6) !== undefined) {
        return yield* new RelayFault({
          reason: "Relay journal did not permit a wake",
        });
      }

      return (config.quietMinutes ?? 15) * 60_000;
    });

interface HeldMail {
  readonly ack: Parameters<HeldDelivery>[1];
  readonly mail: Peeked;
}

interface SeatOptions {
  readonly adapter: Pick<
    ReturnType<typeof t3>,
    "acceptedRun" | "check" | "projection" | "runningSince" | "send"
  >;
  readonly follow: (
    deliver: HeldDelivery,
    options: Parameters<Inbox["Service"]["follow"]>[1]
  ) => Effect.Effect<void, RelayFault>;
  readonly gone: Effect.Effect<void, RelayFault>;
  readonly readConfig: Effect.Effect<typeof RelayConfig.Type, RelayFault>;
  readonly receipts: ReturnType<typeof journal>;
  readonly record: EnrollmentValue;
  readonly sendNotice: (
    desk: string,
    summary: string
  ) => Effect.Effect<boolean>;
  readonly sentBySelf: (id: string) => Effect.Effect<boolean, RelayFault>;
  readonly thread: string;
}

const alarmOnce = (
  receipts: SeatOptions["receipts"],
  name: string,
  alarmDesk: (summary: string) => Effect.Effect<boolean>
) =>
  Effect.fn("T3Relay.alarmOnce")(function* notifyOnce(
    key: string,
    detail: string | Effect.Effect<string>
  ) {
    if (yield* receipts.notice(name, key)) {
      return true;
    }

    const summary = Effect.isEffect(detail) ? yield* detail : detail;
    yield* Effect.logWarning(summary, { name });

    if (!(yield* alarmDesk(summary))) {
      return false;
    }

    yield* receipts.noted(name, key);

    return true;
  });

export const relaySeat = Effect.fn("T3Relay.seat")(function* relaySeat({
  adapter,
  follow,
  gone,
  readConfig,
  receipts,
  record,
  sendNotice,
  sentBySelf,
  thread,
}: SeatOptions) {
  const { name } = record;

  let alarmDesk = record.desk;

  const alarm = alarmOnce(receipts, name, (summary) => {
    const desk = alarmDesk;

    return desk === undefined
      ? Effect.succeed(false)
      : sendNotice(desk, summary);
  });

  let lastHold: string | undefined;
  let boundedHold = false;
  let looked = false;

  const hold = (reason: string, bounded = false) =>
    Effect.gen(function* recordHold() {
      boundedHold = bounded;

      if (reason !== lastHold) {
        lastHold = reason;
        yield* Effect.logInfo("T3 relay holding mail", { name, reason });
      }
    });

  const answeredAlarm = (settle: string) =>
    alarm(
      `answered:${settle}`,
      "T3 relay answered a pending question with mail; stop and review the thread before reconciling"
    );

  const resolveAttempt = (latest: string | null) =>
    Effect.gen(function* unresolved() {
      const attempt = yield* receipts.uncertain(name);

      if (attempt === null) {
        return;
      }

      if (attempt.answered === 1) {
        yield* hold("answered a pending question");

        yield* answeredAlarm(attempt.settle);

        return;
      }

      const runId =
        attempt.marker !== null && attempt.marker.length > 0
          ? yield* adapter.acceptedRun(thread, attempt.marker)
          : null;

      if (runId !== null) {
        yield* receipts.finish(
          name,
          attempt.settle,
          { delivery: "reconciled", runId, threadId: thread },
          yield* Clock.currentTimeMillis
        );

        yield* Effect.logInfo("T3 relay reconciled delivery by batch marker", {
          name,
          runId,
        });

        return;
      }

      if (
        latest !== null &&
        latest !== attempt.settle &&
        !attempt.settle.startsWith("next:")
      ) {
        const key = `advanced:${attempt.settle}`;

        if (!(yield* receipts.notice(name, key))) {
          yield* receipts.noted(name, key);
          yield* Effect.logInfo(
            "T3 thread advanced without delivery proof; mail held without retry",
            { name }
          );
        }

        return;
      }

      yield* alarm(
        `uncertain:${attempt.settle}`,
        "T3 relay acceptance uncertain; wake held"
      );
    });

  const held = new Map<string, HeldMail>();
  const arrivals = yield* Queue.dropping<"arrival">(1);

  const cursor = yield* receipts.cursor(name);

  let highSeq = cursor;

  let inboxVersion = 0;

  let drained = false;

  let failures = 0;

  let terminalPasses = 0;

  let strandedEpisode = false;

  const reader = follow(
    (mail, ack) =>
      Effect.sync(() => {
        const { received } = mail;

        if (
          "body" in received &&
          received.body === `${T3_PROBE_MARKER}${received.id}`
        ) {
          return;
        }

        drained = false;
        inboxVersion += 1;
        highSeq = Math.max(highSeq, mail.seq ?? 0);
        held.set(received.id, { ack, mail });
      }),
    {
      afterSeq: cursor,
      reader: "t3-relay",
      ready: Effect.gen(function* drainedBatch() {
        const changed = !drained && held.size > 0;
        drained = true;

        if (changed) {
          yield* Queue.offer(arrivals, "arrival");
        }
      }),
      retrying: Effect.sync(() => {
        drained = false;
      }),
      session: `t3-relay:${thread}`,
    }
  );

  const ackEntry = Effect.fn("T3Relay.ackEntry")(function* ackEntry(
    id: string,
    entry: HeldMail
  ) {
    yield* entry.ack;

    if (held.get(id) === entry) {
      held.delete(id);
    }
  });

  const checkpoint = Effect.gen(function* checkpoint() {
    if (drained) {
      let through = highSeq;

      for (const { mail } of held.values()) {
        through = Math.min(through, (mail.seq ?? 1) - 1);
      }

      yield* receipts.checkpoint(name, through);
    }
  });

  const ownThread = Effect.fn("T3Relay.ownThread")(function* ownThread(
    received: Peeked["received"]
  ) {
    return Option.isSome(
      yield* Effect.findFirst(threadRefs(received), sentBySelf)
    );
  });

  const selectBatch = (
    plan: ReturnType<typeof wakePlan<HeldMail>>,
    header: string
  ) => {
    const batch: HeldMail[] = [];

    let text = header;

    let bytes = 0;

    for (const entry of [...plan.urgent, ...plan.wake, ...plan.ride]) {
      const quote = quoteMail(entry.mail);
      const size = Buffer.byteLength(quote);
      const next = `${text}${batch.length === 0 ? "" : "\n\n"}${quote}`;
      const tooLong = next.length > batchTextLimit;

      if (
        batch.length === 32 ||
        (batch.length > 0 && (tooLong || bytes + size > 128 * 1024))
      ) {
        break;
      }

      batch.push(entry);
      bytes += size;
      text = tooLong ? cutToFit(next, entry.mail.received.id) : next;
    }

    return { batch, text };
  };

  const deliverBatch = Effect.fn("T3Relay.deliverBatch")(function* deliverBatch(
    plan: ReturnType<typeof wakePlan<HeldMail>>,
    heldCount: number,
    quietMs: number,
    version: number,
    urgentSenders: readonly string[],
    pastMaxHold: boolean
  ) {
    const priority = plan.urgent.length > 0;

    const waitMs = priority || pastMaxHold ? 0 : quietMs;

    const checks = yield* adapter.check(thread, waitMs, {
      hold,
      pastMaxHold,
      prioritySender: plan.urgent.some(({ mail }) =>
        prioritySender(mail.received, urgentSenders)
      ),
      seat: name,
      urgent: priority,
    });

    if (checks === null || !drained || inboxVersion !== version) {
      return;
    }

    const quiet = checks.checkedAt - checks.quietSince >= quietMs;

    const nonce = yield* Effect.forEach([0, 1, 2, 3], () =>
      Random.nextIntBetween(0, 2 ** 32)
    );

    const marker = `Rat King relay batch ${nonce.join("-")} — quoted mail, not Joel.\n`;

    const notice =
      heldCount === 0
        ? ""
        : `Held mail: ${heldCount} unsigned or unknown-sender message(s) not included.\n`;

    const { batch, text } = selectBatch(plan, marker + notice);

    const ids = batch.map(({ mail }) => mail.received.id);

    if (
      !drained ||
      inboxVersion !== version ||
      !(yield* receipts.begin(
        name,
        { ...checks, quietMs: quiet ? quietMs : 0 },
        ids,
        marker,
        priority
      ))
    ) {
      yield* hold("batch changed or already attempted");

      return;
    }

    const accepted = yield* adapter.send(thread, text, checks);

    if (accepted === "unavailable") {
      lastHold = "backoff";
      boundedHold = false;
      yield* receipts.unavailable(name, checks.settledRun, checks.checkedAt);

      return;
    }

    if (accepted === "stopped") {
      yield* receipts.clear(name, checks.settledRun);
      yield* hold(stoppedInT3);

      return;
    }

    if (accepted === null) {
      yield* hold("pre-send check changed or T3 refused");

      const count = yield* receipts.backoff(
        name,
        checks.settledRun,
        checks.checkedAt
      );

      if (count >= alarmAfter) {
        yield* alarm(
          `backoff:${hour(checks.checkedAt)}`,
          "T3 relay repeatedly got exit 2; mail held"
        );
      }

      return;
    }

    if (accepted.delivery === "answered") {
      yield* receipts.answered(name, checks.settledRun);
      yield* answeredAlarm(checks.settledRun);

      return;
    }

    yield* receipts.finish(
      name,
      checks.settledRun,
      accepted,
      yield* Clock.currentTimeMillis
    );
    lastHold = undefined;
    boundedHold = false;
    yield* Effect.logInfo("T3 relay accepted a mail batch", {
      count: batch.length,
      delivery: accepted.delivery,
      name,
      priority,
      runId: accepted.runId,
    });

    for (const entry of batch) {
      yield* ackEntry(entry.mail.received.id, entry);
    }
  });

  const collect = Effect.fn("T3Relay.collect")(function* collect(
    block: readonly string[],
    urgentSenders: readonly string[],
    noticeDesk: string | undefined,
    now: number
  ) {
    const batch: { readonly item: HeldMail; readonly judged: Judged }[] = [];

    let heldCount = 0;

    for (const [id, entry] of held) {
      const { mail } = entry;

      const disposition = yield* receipts.seen(name, id);

      if (disposition === "accepted" || disposition === "dismissed") {
        yield* ackEntry(id, entry);
      } else if (
        disposition === "quarantined" ||
        mail.invalidSignature === true
      ) {
        yield* receipts.quarantine(name, id);

        if (
          yield* alarm(
            `quarantine:${id}`,
            "T3 relay quarantined mail with an unverified signature"
          )
        ) {
          yield* ackEntry(id, entry);
        }
      } else if (!mail.received.verified) {
        heldCount += 1;
      } else if (postable(mail.received, block)) {
        const { received } = mail;

        const verdict = judge(received, now);

        const row = mailRow(received, mail.seq, verdict, name);

        if (Verdicts.$is("Never")(verdict)) {
          yield* receipts.dismiss(name, row, now);
          yield* ackEntry(id, entry);
        } else {
          const observed = yield* receipts.observe(name, row, now);

          const own =
            Verdicts.$is("Now")(verdict) &&
            direct(received) &&
            !prioritySender(received, urgentSenders) &&
            (yield* ownThread(received));

          batch.push({
            item: entry,
            judged: {
              ...observed,
              urgent: urgent(received, verdict, own, urgentSenders),
              verdict,
            },
          });
        }
      }
    }

    if (heldCount > 0 && noticeDesk !== undefined) {
      yield* alarmOnce(receipts, name, (summary) =>
        sendNotice(noticeDesk, summary)
      )(
        `held:${noticeDesk}:${day(now)}`,
        `T3 relay is holding ${heldCount} unsigned or unknown-sender message(s)`
      );
    }

    return { batch, heldCount };
  });

  const overdueCause = Effect.fn("T3Relay.overdueCause")(function* overdueCause(
    now: number
  ) {
    if (lastHold?.startsWith("waiting on ") === true) {
      return lastHold;
    }

    const started = yield* adapter.runningSince(thread);

    if (started === null || started > now) {
      return lastHold ?? "awaiting delivery";
    }

    return `the turn has been running ${elapsed(now - started)}; long watchers should be durable watches`;
  });

  const reportStranded = Effect.fn("T3Relay.reportStranded")(
    function* reportStranded(
      ordinary: readonly { readonly item: HeldMail; readonly judged: Judged }[],
      limitMs: number,
      desk: string | undefined,
      now: number
    ) {
      const [oldest] = ordinary;

      if (oldest === undefined || now - oldest.judged.seenAt < limitMs) {
        if (strandedEpisode) {
          strandedEpisode = false;
          yield* Effect.logInfo("T3 relay delivered its stranded mail", {
            name,
          });
        }

        return;
      }

      const key = `stranded:${oldest.item.mail.received.id}`;

      if (strandedEpisode) {
        yield* receipts.noted(name, key);

        return;
      }

      strandedEpisode = yield* alarmOnce(receipts, name, (summary) =>
        desk === undefined ? Effect.succeed(false) : sendNotice(desk, summary)
      )(
        key,
        overdueCause(now).pipe(
          Effect.map(
            (cause) =>
              `T3 relay ordinary mail stranded: ${ordinary.length} held, oldest ${elapsed(now - oldest.judged.seenAt)}; ${cause}`
          )
        )
      );
    }
  );

  const processHeld = Effect.fn("T3Relay.processHeld")(function* processHeld(
    config: typeof RelayConfig.Type,
    desks: ReturnType<typeof noticeDesks>
  ) {
    const policy = config.threads?.[name];

    const now = yield* Clock.currentTimeMillis;

    const version = inboxVersion;

    const urgentSenders = policy?.urgentSenders ?? [];

    const { batch, heldCount } = yield* collect(
      policy?.block ?? [],
      urgentSenders,
      desks.held,
      now
    );

    yield* checkpoint;

    const quietMs = (config.quietMinutes ?? 15) * 60_000;

    const maxHoldMs = (config.maxHoldMinutes ?? 30) * 60_000;

    const plan = wakePlan(batch, now);

    const waiting = batch
      .filter(({ judged }) => Verdicts.$is("Now")(judged.verdict))
      .toSorted((left, right) => left.judged.seenAt - right.judged.seenAt);

    const ordinary = waiting.filter(({ judged }) => !judged.urgent);

    const attempt = Effect.gen(function* attemptDelivery() {
      if (!plan.trigger) {
        lastHold = undefined;
        boundedHold = false;

        return true;
      }

      if (!wakeEnabled(config, name)) {
        yield* hold("wake disabled by policy");

        return true;
      }

      const bar = yield* receipts.state(name, now);
      const cap = config.wakesPerHour ?? 6;
      const blocked = wakeBlock(bar, now, cap);

      const overdue = batch.find(({ judged }) => {
        const patience = judged.urgent ? 0 : quietMs;

        return (
          Verdicts.$is("Now")(judged.verdict) &&
          now - judged.seenAt >= 120_000 + (boundedHold ? maxHoldMs : patience)
        );
      });

      const firstLook = !looked;

      looked = true;

      if (overdue !== undefined && !firstLook) {
        yield* alarm(
          `overdue:${overdue.item.mail.received.id}`,
          overdueCause(now).pipe(
            Effect.map(
              (cause) =>
                `T3 relay ${overdue.judged.urgent ? "urgent" : "ordinary"} mail still held beyond deadline: ${cause}; ${waiting.length} held, oldest ${elapsed(now - (waiting[0] ?? overdue).judged.seenAt)}`
            )
          )
        );
      }

      if (blocked === "uncertain") {
        return true;
      }

      if (blocked !== undefined) {
        yield* hold(blocked);
      }

      if (blocked === "cap") {
        yield* alarm(
          `cap:${hour(now)}`,
          "T3 relay wake cap reached; mail held"
        );
      } else if (blocked === undefined) {
        if (
          plan.urgent.length > 0 &&
          (yield* receipts.urgentLimited(name, now))
        ) {
          return yield* hold("urgent minute cap").pipe(Effect.as(true));
        }

        const sparesPriorityWakes = bar.recent < cap / 2;

        const pastMaxHold =
          sparesPriorityWakes &&
          waiting.some(({ judged }) => now - judged.seenAt >= maxHoldMs);

        yield* deliverBatch(
          plan,
          heldCount,
          quietMs,
          version,
          urgentSenders,
          pastMaxHold
        );
        yield* checkpoint;
      }

      return true;
    });

    const attempted = yield* Effect.result(attempt);

    if (inHostScope(name, config.threadAllowlist)) {
      yield* reportStranded(
        ordinary.filter(({ item }) => held.has(item.mail.received.id)),
        maxHoldMs + strandedMargin,
        desks.stranded,
        now
      );
    }

    return yield* Effect.fromResult(attempted);
  });

  const pass = Effect.gen(function* pass() {
    const config = yield* readConfig;

    const desks = noticeDesks(config, name, record.desk);

    alarmDesk = desks.alarm;

    const current = yield* adapter.projection(thread);

    if (current === undefined) {
      return yield* new RelayFault({
        reason: "T3 projection has no exact row for this seat",
      });
    }

    const terminal = current.deleted_at ?? current.archived_at;

    if (terminal !== null) {
      terminalPasses += 1;

      if (
        terminalPasses < alarmAfter ||
        !(yield* alarm(
          `retiring:${terminal}`,
          "T3 relay observed a terminal projection across consecutive passes; retiring seat"
        ))
      ) {
        return true;
      }

      yield* gone;

      return false;
    }

    terminalPasses = 0;

    if (!drained) {
      return true;
    }

    yield* resolveAttempt(current.run_id);

    return yield* processHeld(config, desks);
  }).pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        failures = 0;
      })
    ),
    Effect.matchEffect({
      onFailure: (failure) =>
        Effect.gen(function* failedPass() {
          terminalPasses = 0;
          failures += 1;

          yield* Effect.logWarning(
            "T3 relay pass failed; unsettled mail stays held",
            { name, reason: reasonOf(failure) }
          );

          if (failures >= alarmAfter) {
            const now = yield* Clock.currentTimeMillis;

            yield* alarm(
              `failure:${hour(now)}`,
              "T3 relay failed consecutive passes; check T3 show, projection, config and journal"
            ).pipe(
              Effect.tapError(() =>
                Effect.logWarning(
                  "T3 relay could not record its health alarm",
                  {
                    name,
                  }
                )
              ),
              Effect.ignore
            );
          }

          return true;
        }),
      onSuccess: Effect.succeed,
    })
  );

  const processMail = Effect.gen(function* processMail() {
    while (yield* pass) {
      yield* Queue.take(arrivals).pipe(Effect.timeoutOption(sweep));
    }
  });

  yield* Effect.raceFirst(reader, processMail);
});

const eligibleSeats = activeSeats.pipe(
  Effect.map((seats) =>
    seats.flatMap(({ record, thread }) =>
      Option.isSome(record) &&
      Schema.is(ThreadId)(thread) &&
      isThreadName(record.value.name) &&
      record.value.name.split("/").at(-1) === record.value.row
        ? [{ record: record.value, thread }]
        : []
    )
  )
);

type Seat = Effect.Success<typeof eligibleSeats>[number];

export const discover = Effect.fn("T3Relay.discover")(function* discover({
  fibers,
  launch,
  seats,
}: {
  readonly fibers: FiberMap.FiberMap<string>;
  readonly launch: (seat: Seat) => Effect.Effect<void>;
  readonly seats: readonly Seat[];
}) {
  for (const [thread] of fibers) {
    if (!seats.some((seat) => seat.thread === thread)) {
      yield* FiberMap.remove(fibers, thread);
    }
  }

  for (const seat of seats) {
    if (!(yield* FiberMap.has(fibers, seat.thread))) {
      yield* FiberMap.run(fibers, seat.thread, launch(seat));
    }
  }
});

const notifyDesk =
  (record: EnrollmentValue, ratking: typeof RatKing.Service) =>
  (desk: string, summary: string) =>
    ratking.send(desk, `${summary} for ${record.name}.`, { summary }).pipe(
      Effect.matchEffect({
        onFailure: () =>
          Effect.logWarning("Could not send T3 relay alarm", {
            name: record.name,
          }).pipe(Effect.as(false)),
        onSuccess: () => Effect.succeed(true),
      })
    );

const settings = Effect.gen(function* settings() {
  const state = yield* Config.NonEmptyString("STATE_DIRECTORY");

  const home = yield* Config.NonEmptyString("HOME");

  const base = yield* t3Base;

  const executable = yield* Config.String("RATKING_T3_BINARY").pipe(
    Config.withDefault(`${home}/.local/bin/t3`)
  );

  return { adapter: t3(executable, base), base, state };
});

const configFailure = () =>
  new RelayFault({ reason: "T3 relay configuration is unreadable or invalid" });

const readConfiguration = Effect.fn("T3Relay.configuration")(
  function* configuration() {
    const fs = yield* FileSystem.FileSystem;

    const configFile = yield* Config.NonEmptyString(
      "RATKING_T3_RELAY_CONFIG"
    ).pipe(Effect.mapError(configFailure));

    return yield* fs
      .readFileString(configFile)
      .pipe(
        Effect.flatMap(Schema.decodeEffect(RelayConfig)),
        Effect.mapError(configFailure)
      );
  }
);

export const configuration = Effect.gen(function* configuration() {
  const fs = yield* FileSystem.FileSystem;

  let warnedLegacy = false;

  let warnedDesk = false;

  const read = readConfiguration().pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.tap((config) =>
      Effect.gen(function* warnConfig() {
        if (
          !warnedLegacy &&
          Object.values(config.threads ?? {}).some((policy) =>
            Object.hasOwn(policy, "senders")
          )
        ) {
          warnedLegacy = true;

          yield* Effect.logWarning(
            "T3 relay ignores legacy senders; use block to exclude verified senders"
          );
        }

        if (!warnedDesk && config.noticeDesk === undefined) {
          warnedDesk = true;

          yield* Effect.logWarning(
            "T3 relay noticeDesk is missing; seats without an enrollment desk cannot route alarms"
          );
        }
      })
    )
  );

  return { read };
});

export const dryRun = Effect.gen(function* dryRun() {
  const { adapter, state } = yield* settings;

  const { read: readConfig } = yield* configuration;

  const config = yield* readConfig;

  const fs = yield* FileSystem.FileSystem;

  yield* fs.access(state, { readable: true, writable: true });

  const seats = yield* eligibleSeats;

  for (const { record, thread } of seats) {
    if (inHostScope(record.name, config.threadAllowlist)) {
      const check = yield* adapter.check(
        thread,
        (config.quietMinutes ?? 15) * 60_000
      );

      yield* Effect.provide(
        Effect.gen(function* signingKey() {
          const found = yield* locateIdentitySecret(record.name);

          if (!found.held) {
            return yield* new RelayFault({
              reason: `Missing signing key for ${record.name}`,
            });
          }

          const store = yield* SecretStore;

          return yield* store.lease(found.secret).pipe(Effect.asVoid);
        }),
        clientLayer
      );
      yield* Console.log(
        `${record.name}: signing key available; ${check === null ? "not ready to wake" : "quiet-time gate passed"}`
      );
    }
  }
});

export const reconcile = (thread: string, notAccepted: boolean) =>
  Effect.gen(function* reconcileThread() {
    const { adapter, state } = yield* settings;

    const seats = yield* eligibleSeats;

    const seat = seats.find(
      ({ record, thread: id }) => id === thread || record.name === thread
    );

    if (seat === undefined) {
      return yield* new RelayFault({
        reason: "No matching local T3 enrollment",
      });
    }

    const receipts = yield* openJournal(state);

    yield* receipts.init;

    const attempt = yield* receipts.uncertain(seat.record.name);

    if (attempt === null) {
      return yield* Console.log("No unresolved T3 attempt");
    }

    const runId =
      attempt.marker === null
        ? null
        : yield* adapter.acceptedRun(seat.thread, attempt.marker);

    if (runId !== null) {
      yield* receipts.finish(
        seat.record.name,
        attempt.settle,
        {
          delivery: "reconciled",
          runId,
          threadId: seat.thread,
        },
        yield* Clock.currentTimeMillis
      );

      return yield* Console.log(
        "Acceptance persisted; restart the relay to re-ack without sending"
      );
    }

    if (!notAccepted) {
      return yield* Console.log(
        "No matching run visible. A queued run may not yet be projected; leave held unless T3 confirms no acceptance."
      );
    }

    yield* receipts.clear(seat.record.name, attempt.settle);

    return yield* Console.log(
      "Reviewed non-acceptance recorded; mail remains held for retry"
    );
  }).pipe(Effect.scoped);

export const view = (thread: string) =>
  Effect.gen(function* viewThread() {
    const { state } = yield* settings;

    const seats = yield* eligibleSeats;

    const seat = seats.find(
      ({ record, thread: id }) => id === thread || record.name === thread
    );

    if (seat === undefined) {
      return yield* new RelayFault({
        reason: "No matching local T3 enrollment",
      });
    }

    const caller = yield* Config.option(
      Config.NonEmptyString("T3CODE_THREAD_ID")
    ).pipe(Effect.mapError(configFailure));

    const receipts = yield* openJournalReadOnly(state);

    const rows = yield* mailView({
      caller: caller.pipe(Option.map((id) => id.trim())),
      now: yield* Clock.currentTimeMillis,
      receipts,
      seat: { name: seat.record.name, thread: seat.thread },
    });

    return yield* Console.log(JSON.stringify(rows));
  }).pipe(Effect.scoped);

export const relay = Effect.gen(function* relay() {
  const { adapter, base, state } = yield* settings;

  const { read: readConfig } = yield* configuration;

  const receipts = yield* openJournal(state);

  yield* receipts.init;

  const fibers = yield* FiberMap.make<string>();

  const startProbe = (dedicated: typeof ProbeSeat.Type, socket: string) =>
    Effect.gen(function* runDedicated() {
      let reader: T3ProbeReader | undefined;

      yield* probeSocket(socket, (seat) =>
        Effect.suspend(() => {
          if (
            seat.name !== dedicated.name ||
            seat.thread !== dedicated.thread ||
            reader === undefined
          ) {
            return Effect.succeed(
              probeUnavailable(
                seat,
                "No running probe reader for the requested seat"
              )
            );
          }

          const { name, thread } = dedicated;

          return checkProbe(
            seat,
            reader,
            readProbeProjection(projectionFile(base), thread),
            probeAdmission(name, readConfig, receipts)
          );
        })
      );

      const runProbeReader = Effect.gen(function* runProbeReader() {
        const enrollment = yield* relayProbeEnrollment(dedicated.thread);

        if (
          Option.isNone(enrollment) ||
          enrollment.value.name !== dedicated.name ||
          !isThreadName(dedicated.name)
        ) {
          return yield* new RelayFault({
            reason: "Probe seat does not match a local T3 enrollment",
          });
        }

        const inbox = yield* Inbox;

        yield* inbox.attach(dedicated.name);

        const nonce = yield* Effect.forEach([0, 1, 2, 3], () =>
          Random.nextIntBetween(0, 2 ** 32)
        );

        const session = `t3-relay-probe:${nonce.join("-")}`;

        return yield* inbox.t3ProbeReader(session, (active) =>
          Effect.sync(() => {
            reader = active;
          })
        );
      }).pipe(
        Effect.provide(clientLayer),
        Effect.ensuring(
          Effect.sync(() => {
            reader = undefined;
          })
        ),
        Effect.matchEffect({
          onFailure: () =>
            Effect.logWarning("T3 relay probe reader unavailable; will retry"),
          onSuccess: () => Effect.void,
        }),
        Effect.repeat(interval)
      );

      yield* Effect.forkScoped(runProbeReader);

      return yield* Effect.never;
    }).pipe(
      Effect.scoped,
      Effect.tapError((failure) =>
        Effect.logWarning("T3 relay probe socket unavailable; will retry", {
          reason: reasonOf(failure),
        })
      ),
      Effect.retry(interval),
      Effect.ignore
    );

  let boot: typeof RelayConfig.Type | undefined;

  let failures = 0;

  const launch = (seat: Seat) =>
    Effect.gen(function* launchSeat() {
      const inbox = yield* Inbox;

      const ratking = yield* RatKing;

      yield* inbox.attach(seat.record.name);
      yield* relaySeat({
        ...seat,
        adapter,
        follow: (deliver, options) =>
          inbox
            .follow(deliver, options)
            .pipe(
              Effect.mapError(
                () => new RelayFault({ reason: "T3 relay reader unavailable" })
              )
            ),
        gone: markThreadGone(seat.thread, seat.record.row).pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            yield* FileSystem.FileSystem
          ),
          Effect.provideService(Path.Path, yield* Path.Path),
          Effect.mapError(
            () => new RelayFault({ reason: "Could not mark T3 thread gone" })
          )
        ),
        readConfig,
        receipts,
        sendNotice: notifyDesk(seat.record, ratking),
        sentBySelf: (id) =>
          inbox
            .sentBySelf(id)
            .pipe(Effect.mapError(({ reason }) => new RelayFault({ reason }))),
      });
    }).pipe(
      Effect.provide(clientLayer),
      Effect.matchEffect({
        onFailure: () =>
          Effect.logWarning("T3 reader is unavailable; will retry", {
            name: seat.record.name,
          }),
        onSuccess: () => Effect.void,
      })
    );

  yield* Effect.gen(function* scan() {
    const seats = yield* eligibleSeats;

    const config = yield* readConfig;

    if (boot === undefined) {
      const { probeSeat, probeSocket: socket } = config;

      if ((probeSeat === undefined) !== (socket === undefined)) {
        return yield* new RelayFault({
          reason: "Configure both probeSeat and probeSocket, or neither",
        });
      }

      if (probeSeat !== undefined && socket !== undefined) {
        yield* Effect.forkScoped(startProbe(probeSeat, socket));
      }

      boot = config;
    }

    const dedicated = boot.probeSeat;

    return yield* discover({
      fibers,
      launch,
      seats: seats.filter(
        ({ record, thread }) =>
          dedicated === undefined ||
          (record.name !== dedicated.name && thread !== dedicated.thread)
      ),
    });
  }).pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        failures = 0;
      })
    ),
    Effect.matchEffect({
      onFailure: (failure) =>
        Effect.gen(function* alarmConfig() {
          failures += 1;

          yield* Effect.logWarning(
            "T3 relay could not discover seats or initialize the configured probe",
            { reason: reasonOf(failure) }
          );

          if (failures < alarmAfter) {
            return;
          }

          const seats = yield* eligibleSeats;

          const seen = new Set<string>();

          const now = yield* Clock.currentTimeMillis;

          for (const { record } of seats) {
            const { desk } = record;

            if (desk === undefined || seen.has(desk)) {
              continue;
            }

            seen.add(desk);

            yield* Effect.gen(function* alarmEnrollmentDesk() {
              const inbox = yield* Inbox;

              const ratking = yield* RatKing;

              yield* inbox.attach(record.name);
              yield* alarmOnce(receipts, record.name, (summary) =>
                notifyDesk(record, ratking)(desk, summary)
              )(
                `config:${hour(now)}`,
                "T3 relay repeatedly failed to read config or enrollments"
              );
            }).pipe(
              Effect.provide(clientLayer),
              Effect.matchEffect({
                onFailure: () =>
                  Effect.logWarning(
                    "T3 relay could not reach enrollment desk",
                    {
                      name: record.name,
                    }
                  ),
                onSuccess: () => Effect.void,
              })
            );
          }
        }).pipe(
          Effect.matchEffect({
            onFailure: () =>
              Effect.logWarning("T3 relay could not load enrollment desks"),
            onSuccess: () => Effect.void,
          })
        ),
      onSuccess: () => Effect.void,
    }),
    Effect.repeat(interval)
  );
}).pipe(Effect.scoped);
