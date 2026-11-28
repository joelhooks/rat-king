import { it } from "@effect/vitest";
import { Option, Schema } from "effect";
import { expect } from "vitest";

import { listView, rolesView, suggestNames } from "../src/directory-view.ts";
import type { Listed } from "../src/directory.ts";
import { age, presenceLine } from "../src/presence.ts";
import { pivotReceipt, sameReaderIdentity } from "../src/reader-journal.ts";
import type { ReaderJournal } from "../src/reader-journal.ts";
import { epoch, id, integer, iso } from "./client-rule-inputs.ts";

const row = (name: string, extra: Partial<Listed> = {}): Listed => ({
  aliases: [],
  did: `did:web:fixture.invalid:${name}`,
  name,
  reserved: false,
  ...extra,
});

it.prop(
  "directory exposes DIDs only in explicit all-row mode, even for self",
  [id],
  ([n]) => {
    const self = `fixture-${n}`;
    const entry = row(self);
    expect(listView([entry], self, {}).text).not.toContain(entry.did);
    expect(listView([entry], self, { all: true }).text).toContain(entry.did);
  }
);

it.prop(
  "directory alias display ends on a UTF-8 boundary within the per-alias budget",
  [integer(32, 100), Schema.Literals(["🐀", "🦉"])],
  ([count, glyph]) => {
    const updated = row("fixture", { aliases: [glyph.repeat(count)] });
    const page = listView([updated], undefined, {});
    expect(page.text).toContain(`(alias ${glyph.repeat(29)}…)`);
    expect(page.text).not.toContain("�");
  }
);

it.prop(
  "directory aliases cannot inject a second row into the text page",
  [id, Schema.Literals(["\n", "\r", "\r\n"])],
  ([n, newline]) => {
    const { text } = listView(
      [row("fixture", { aliases: [`first-${n}${newline}- forged`] })],
      undefined,
      {}
    );

    expect(
      text.split("\n").filter((line) => line.startsWith("- "))
    ).toHaveLength(1);
  }
);

it.prop(
  "directory cursor advances by actual rendered rows, not the requested page size",
  [integer(1, 6), integer(4, 10)],
  ([offset, limit]) => {
    const rows = Array.from({ length: offset + 2 }, (_, index) =>
      row(`fixture-${index}`)
    );

    const page = listView(rows, undefined, { limit, offset });
    expect(page.shown).toBe(2);
    expect(page.nextOffset).toBe(offset + 2);
    expect(page.text).not.toContain("… 0 more");
  }
);

it.prop(
  "role pages can match the target owner scope even when the displayed role name is unrelated",
  [id],
  ([n]) => {
    const team = `team-${n}`;

    const roles = [
      { name: "deploy", role: "Deploy automation", target: `${team}/leader` },
      { name: "review", role: "Review", target: `other-${team}/leader` },
    ];

    const page = rolesView(roles, `${team}/leader`, {
      match: `${team.toUpperCase()}/`,
    });

    expect(page.shown).toBe(1);
    expect(page.text).toContain(
      `- deploy (row ${team}/leader) · Deploy automation · you`
    );
    expect(page.text).not.toContain("- review");
  }
);

it.prop(
  "role descriptions match case-insensitively without changing the role label",
  [id],
  ([n]) => {
    const roles = [
      { name: "review", role: `Build audit-${n}`, target: "review" },
    ];

    const page = rolesView(roles, undefined, { match: `AUDIT-${n}` });
    expect(page.text).toContain(`- review · Build audit-${n}`);
    expect(page.text).not.toContain("(row review)");
  }
);

it.prop(
  "the role cursor follows sorted order without repeating the prior row",
  [integer(2, 9)],
  ([length]) => {
    const roles = Array.from({ length }, (_, index) => ({
      name: `role-${index}`,
      role: "fixture role",
      target: `team/reader-${index}`,
    })).toReversed();

    const first = rolesView(roles, undefined, { limit: 1 });

    const next = rolesView(roles, undefined, {
      limit: length,
      offset: first.nextOffset,
    });

    expect(first.text).toContain("- role-0 ");
    expect(next.text).not.toContain("- role-0 ");
    expect(next.nextOffset).toBe(length);
  }
);

it.prop(
  "name suggestions return at most three unique names regardless of duplicate candidates",
  [integer(4, 9), id],
  ([length, n]) => {
    const prefix = `fixture-${n}`;
    const names = Array.from({ length }, (_, index) => `${prefix}-${index}`);
    expect(suggestNames(prefix, [...names.toReversed(), ...names])).toEqual(
      names.slice(0, 3)
    );
  }
);

it.prop(
  "reader age floors subsecond values and never reports negative time",
  [integer(1, 999), id],
  ([remainder, earlier]) => {
    expect(age(-earlier)).toBe("0 s");
    expect(age(4999 - remainder)).toBe("4 s");
  }
);

it.prop(
  "reader age uses minutes up to the next full hour",
  [integer(1, 59), integer(0, 59_999)],
  ([minutes, tail]) => {
    expect(age(minutes * 60_000 + tail)).toBe(`${minutes} min`);
  }
);

it.prop(
  "reader age switches from hours to whole days at two days",
  [integer(0, 3_599_999)],
  ([tail]) => {
    expect(age(47 * 3_600_000 + tail)).toBe("47 h");
    expect(age(48 * 3_600_000 + tail)).toBe("2 d");
  }
);

it.prop(
  "held live readers never get offline-queue diagnostics even with stale evidence",
  [epoch, id],
  ([now, days]) => {
    expect(
      presenceLine(
        { held: true, lastHeldAt: iso(now - days * 86_400_000) },
        now
      )
    ).toEqual(Option.none());
  }
);

it.prop(
  "the batch-intake hint lasts exactly fifteen minutes",
  [epoch],
  ([now]) => {
    expect(
      Option.getOrThrow(
        presenceLine({ held: false, lastHeldAt: iso(now - 900_000) }, now)
      )
    ).toContain("queued for batch intake");
    expect(
      Option.getOrThrow(
        presenceLine({ held: false, lastHeldAt: iso(now - 900_001) }, now)
      )
    ).toContain("waits in its mailbox");
  }
);

const journal = (generation: number): typeof ReaderJournal.Type => ({
  did: "did:web:fixture.invalid",
  generation,
  keyReference: "fixture-key",
  name: "fixture-reader",
  pending: { inbound: [], outbound: [] },
  session: `session-${generation}`,
  shownIds: [],
  shownTurns: [],
});

it.prop(
  "reader journal custody permits different sessions and generations for the same identity",
  [id, id],
  ([generation, delta]) => {
    const parent = journal(generation);
    expect(sameReaderIdentity(parent, journal(generation + delta))).toBe(true);
  }
);

it.prop(
  "a journal from different key custody never transfers even for the same DID and name",
  [id],
  ([n]) => {
    const saved = journal(n);
    expect(
      sameReaderIdentity(saved, { ...saved, keyReference: `other-key-${n}` })
    ).toBe(false);
  }
);

it.prop(
  "journal custody does not transfer between different names or DIDs",
  [id, Schema.Literals(["did", "name"])],
  ([n, field]) => {
    const saved = journal(n);
    expect(
      sameReaderIdentity(saved, { ...saved, [field]: `different-${n}` })
    ).toBe(false);
  }
);

it.prop(
  "a pivot receipt carries both custody identities without swapping their generations or sessions",
  [id, id],
  ([generation, delta]) => {
    const parent = journal(generation);
    const child = journal(generation + delta);
    expect(pivotReceipt(parent, child)).toMatchObject({
      generation: child.generation,
      parentGeneration: parent.generation,
      parentSession: parent.session,
      session: child.session,
    });
  }
);

it.prop(
  "a pivot records before and after message sets independently of each other's queue lengths",
  [Schema.Array(id), Schema.Array(id)],
  ([old, next]) => {
    const before = { inbound: old.map((n) => `old-${n}`), outbound: [] };
    const after = { inbound: [], outbound: next.map((n) => `new-${n}`) };

    const receipt = pivotReceipt(
      { ...journal(1), pending: before },
      { ...journal(2), pending: after }
    );

    expect(receipt).toMatchObject({
      after,
      before,
      counts: {
        after: { inbound: 0, outbound: next.length },
        before: { inbound: old.length, outbound: 0 },
      },
    });
  }
);
