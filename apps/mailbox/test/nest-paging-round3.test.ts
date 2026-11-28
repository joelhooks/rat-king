import { it } from "@effect/vitest";
import { DateTime, Schema } from "effect";
import { expect } from "vitest";

import type {
  AlarmReadingValue,
  AlarmStateValue,
} from "../../../stacks/nest/alarm-config.ts";
import {
  pagingWake,
  readerAbsence,
  rememberWakeTargets,
} from "../../../stacks/nest/alarm-wakes.ts";
import type { WakeSighting } from "../../../stacks/nest/alarm-wakes.ts";
import { clearPageText, mayPage, pageDue } from "../../../stacks/nest/alarm.ts";
import type { AlarmJournalValue } from "../../../stacks/nest/alarm.ts";
import type { HealthDigest } from "../../../stacks/nest/health.ts";
import {
  projectMailboxOpsHealth,
  projectOpsDigest,
  projectOpsHealth,
} from "../../../stacks/nest/ops-read.ts";

const integer = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const id = integer(1, 1000);

const epoch = integer(1_700_000_000_000, 1_900_000_000_000);

const firing = (since: number): AlarmStateValue => ({
  context: { lastSent: since, severity: "critical", since },
  value: "firing",
});

const critical: AlarmReadingValue = {
  evidence: "fixture evidence",
  severity: "critical",
  status: "firing",
};

type Page = AlarmJournalValue["pages"][number];

it.prop(
  "paging waits a full ten minutes without an ack even when the incident persisted from the previous sample",
  [epoch, integer(1, 90)],
  ([since, extra]) => {
    const state = firing(since);
    expect(
      pageDue([], "celld.down", state, state, critical, since + 600_000 - extra)
    ).toBe(false);
    expect(
      pageDue([], "celld.down", state, state, critical, since + 600_000)
    ).toBe(true);
  }
);

it.prop(
  "owner and stranded mail use the scoped paging path, never the general page",
  [epoch, id],
  ([since, n]) => {
    const state = firing(since);

    for (const key of [
      "wake.unacked",
      `mail.owner/row-${n}`,
      `mail.stranded/row-${n}`,
    ] as const) {
      expect(pageDue([], key, state, state, critical, since + 600_000)).toBe(
        false
      );
    }
  }
);

it.prop(
  "a prior page for the exact same incident suppresses repeat notifications even outside rate limits",
  [epoch, id],
  ([since, n]) => {
    const state = firing(since);
    const now = since + 86_401_000 + n;
    const old = { at: since, incident: since, key: "celld.down" } as const;
    expect(pageDue([old], "celld.down", state, state, critical, now)).toBe(
      false
    );
    expect(
      pageDue(
        [{ ...old, incident: since - 1 }],
        "celld.down",
        state,
        state,
        critical,
        now
      )
    ).toBe(true);
  }
);

it.prop(
  "warning readings do not page for a critical state whose notification history is otherwise eligible",
  [epoch],
  ([since]) => {
    const state = firing(since);
    expect(
      pageDue(
        [],
        "celld.down",
        state,
        state,
        { ...critical, severity: "warn" },
        since + 600_001
      )
    ).toBe(false);
  }
);

it.prop(
  "clear notices do not prevent a later firing page for the same incident",
  [epoch, id],
  ([since, n]) => {
    const state = firing(since);

    const clear = {
      at: since + n,
      incident: since,
      key: "celld.down",
      kind: "clear",
    } as const;

    expect(
      pageDue([clear], "celld.down", state, state, critical, since + 600_000)
    ).toBe(true);
  }
);

it.prop(
  "per-alarm page suppression ends exactly six hours after a firing page",
  [epoch, integer(1, 999)],
  ([at, gap]) => {
    const pages: readonly Page[] = [{ at, key: "celld.down" }];
    expect(mayPage(pages, "celld.down", at + 21_600_000 - gap)).toBe(false);
    expect(mayPage(pages, "celld.down", at + 21_600_000)).toBe(true);
    expect(mayPage(pages, "ship.failed", at + gap)).toBe(true);
  }
);

it.prop(
  "clear notices do not consume the six-page incident budget",
  [epoch, integer(1, 30)],
  ([now, offset]) => {
    const firings = Array.from({ length: 5 }, (_, index): Page => ({
      at: now - index - offset,
      key: "celld.down",
    }));

    expect(
      mayPage(
        [...firings, { at: now, key: "ship.failed", kind: "clear" }],
        "ship.failed",
        now
      )
    ).toBe(true);
    expect(
      mayPage(
        [...firings, { at: now, key: "issuer.broken" }],
        "ship.failed",
        now
      )
    ).toBe(false);
  }
);

it.prop(
  "the page budget forgets exactly 24-hour-old firing pages",
  [epoch, integer(1, 20)],
  ([now, count]) => {
    const pages = Array.from({ length: 6 + count }, (_, index): Page => ({
      at: now - 86_400_000 - index,
      key: "celld.down",
    }));

    expect(mayPage(pages, "ship.failed", now)).toBe(true);
    expect(mayPage(pages, "ship.failed", now - 100)).toBe(false);
  }
);

it.prop(
  "a clear page cannot report a negative elapsed time after clock rollback",
  [epoch, id],
  ([incident, rollback]) => {
    expect(
      clearPageText("ship.failed", incident, incident - rollback)
    ).toContain("after 0 seconds");
  }
);

const health = (now: number): HealthDigest => ({
  backup: { lastRun: null, newest: null, nextRun: null },
  health: { latencyMs: null, status: null },
  listeners: null,
  observedAt: DateTime.makeUnsafe(now),
  reasons: [],
  retention: null,
  services: { celld: null, seaweedfs: null },
  status: "ok",
  storage: { dataDirs: null, objects: null, slots: null },
  unavailable: {},
});

const mailbox = (now: number, quietUnacked: number) => ({
  complete: true,
  lastAck: null,
  lease: { expiresAt: now, generation: 1, holder: "fixture", pane: null },
  oldestWake: null,
  quietUnacked,
});

const counts = { fallbacks: 0, lost: 0, quarantined: 0, sent: 0 };

it.prop(
  "ops digest reports traffic loss as failure despite a healthy mailbox, without mislabeling the mailbox",
  [epoch, id],
  ([now, lost]) => {
    const result = projectOpsDigest(health(now), { ...counts, lost }, now);
    expect(result).toMatchObject({
      comms: { lost_24h: lost },
      mailbox: { status: "ok" },
      status: "fail",
    });
  }
);

it.prop(
  "ops digest counts issues without passing through raw reasons or source measurements",
  [epoch, id],
  ([now, n]) => {
    const reasons = Array.from(
      { length: (n % 15) + 1 },
      (_, i) => `fixture detail ${i}`
    );

    const result = projectOpsDigest(
      { ...health(now), reasons },
      { ...counts, quarantined: n },
      now
    );

    expect(result).toMatchObject({
      issueCount: reasons.length,
      status: "warn",
    });
    expect(result).not.toHaveProperty("reasons");
    expect(result).not.toHaveProperty("services");
  }
);

it.prop(
  "retirement takes precedence over even a fresh complete mailbox lease",
  [epoch, id],
  ([now, quietUnacked]) => {
    const active = mailbox(now + 100, quietUnacked);

    const result = projectOpsHealth(
      "fixture",
      { ...active, retired: true },
      health(now),
      now
    );

    expect(result).toMatchObject({
      quietUnacked,
      status: "retired",
      undelivered: null,
    });
  }
);

it.prop(
  "an expired lease or incomplete mailbox sample cannot project a green ops health",
  [epoch, id],
  ([now, silent]) => {
    const atExpiry = mailbox(now, silent);

    const incomplete = {
      ...mailbox(now + 1, silent),
      complete: false,
      undelivered: 0,
    };

    expect(
      projectOpsHealth("fixture", atExpiry, health(now), now)
    ).toMatchObject({ status: "unknown", undelivered: null });
    expect(
      projectOpsHealth("fixture", incomplete, health(now), now)
    ).toMatchObject({ status: "unknown", undelivered: 0 });
  }
);

it.prop(
  "ops service projection normalizes an unknown systemd state and does not expose timestamp metadata",
  [epoch, id],
  ([now, n]) => {
    const celld = {
      activeEnterTimestamp: DateTime.makeUnsafe(now),
      activeState: `fixture-${n}`,
      nRestarts: n,
    };

    const result = projectMailboxOpsHealth({
      ...health(now),
      services: { celld, seaweedfs: null },
    });

    expect(result.services).toEqual({
      celld: {
        activeState: "unknown",
        mainPidPresent: null,
        memoryMax: null,
        nRestarts: n,
      },
      seaweedfs: null,
    });
  }
);

const target = (n: number) => ({ name: `row-${n}`, owner: `owner-${n}` });

const waiting = (now: number, n: number): typeof WakeSighting.Type => ({
  ...target(n),
  configured: true,
  health: {
    ...mailbox(now, n),
    lease: null,
    oldestUndeliveredAt: now - 900_001,
    oldestWake: { at: now - 900_001, id: "fixture-wake", sender: "fixture" },
    undelivered: n,
  },
});

it.prop(
  "configured targets with old mail and no lease warn their named owner, not all operators",
  [epoch, id, Schema.Boolean],
  ([now, n, page]) => {
    const sighting = { ...waiting(now, n), page };
    expect(readerAbsence(sighting, now)).toMatchObject({
      recipients: [`owner-${n}`],
      severity: page ? "critical" : "warn",
      status: "firing",
    });
  }
);

it.prop(
  "a retired wake target never raises reader absence even if it has orphaned mail",
  [epoch, id],
  ([now, n]) => {
    const sighting = waiting(now, n);
    expect(readerAbsence({ ...sighting, retired: true }, now)).toEqual({
      status: "ok",
    });
    expect(
      readerAbsence(
        { ...sighting, health: { ...mailbox(now, n), retired: true } },
        now
      )
    ).toEqual({ status: "ok" });
  }
);

it.prop(
  "wake tracking remembers previously confirmed targets through unknown measurements but drops them on recovery",
  [epoch, id],
  ([now, n]) => {
    const previous = [target(n)];
    expect(
      rememberWakeTargets(previous, null, { status: "unknown" }, now)
    ).toEqual(previous);
    expect(
      rememberWakeTargets(previous, [waiting(now, n)], { status: "ok" }, now)
    ).toEqual([]);
  }
);

it.prop(
  "wake paging is opt-in for ordinary targets, even when their mail is overdue",
  [epoch, id],
  ([now, n]) => {
    const sighting = waiting(now, n);
    expect(pagingWake(sighting)).toBe(false);
    expect(pagingWake({ ...sighting, page: false })).toBe(false);
    expect(pagingWake({ ...sighting, page: true })).toBe(true);
  }
);
