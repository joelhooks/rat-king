import { it } from "@effect/vitest";
import * as ListNames from "@rat-king/lexicon/identity.listNames";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { directoryPage } from "../src/directory-page.ts";

const integer = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const n = integer(1, 400);

const empty = Schema.decodeSync(ListNames.Output)({ names: [] });

const fake = (
  output: ListNames.OutputValue,
  seen: ListNames.ParamsValue[] = []
) => ({
  directory: (params: ListNames.ParamsValue) =>
    Effect.sync(() => {
      seen.push(params);

      return output;
    }),
});

const noCall = { directory: () => Effect.die("lookup was not expected") };

const doc = (did: string) => ({
  authentication: [],
  id: did,
  keyAgreement: [],
  verificationMethod: [],
});

const decoded = Schema.decodeUnknownSync(ListNames.Output);

it.effect.prop(
  "live and idle status views reject offsets locally rather than scanning pages",
  [n, Schema.Literals(["live", "idle"])],
  ([offset, status]) =>
    Effect.gen(function* offsetRefusal() {
      expect(yield* directoryPage(noCall, { offset, status })).toContain(
        "cursor: instead of offset:"
      );
    })
);

it.effect.prop(
  "status arrays are encoded once in caller order, and retired views omit retired-hidden advice",
  [n],
  ([limit]) =>
    Effect.gen(function* statuses() {
      const seen: ListNames.ParamsValue[] = [];

      const rendered = yield* directoryPage(fake(empty, seen), {
        limit,
        status: ["unknown", "retired", "idle"],
      });

      expect(seen).toEqual([
        { limit: Math.min(limit, 100), status: "unknown,retired,idle" },
      ]);
      expect(rendered).not.toContain("Retired hidden");
    })
);

it.effect.prop(
  "an invalid status list fails before contacting the directory",
  [n, Schema.Literals(["live", "idle", "retired", "unknown"])],
  ([i, valid]) =>
    Effect.gen(function* invalidStatus() {
      expect(
        yield* directoryPage(noCall, { status: [valid, `invalid-${i}`] }).pipe(
          Effect.flip
        )
      ).toBeDefined();
    })
);

it.effect.prop(
  "the role and parent labels are independent directory observations",
  [n, Schema.Boolean],
  ([i, roleTarget]) =>
    Effect.gen(function* labels() {
      const did = `did:web:item${i}.example.invalid`;
      const name = `fixture/row-${i}`;
      const parentDid = `did:web:parent${i}.example.invalid`;

      const parent = {
        did: parentDid,
        name: `fixture/parent-${i}`,
        session: `parent-${i}`,
      };

      const page = decoded({
        names: [{ did, document: doc(did), name, parent, roleTarget }],
      });

      const rendered = yield* directoryPage(fake(page), {});
      expect(rendered).toContain(
        `- ${name} · ${did} · non-retired${roleTarget ? " · role target" : ""} · child of ${parent.name}`
      );
    })
);

it.effect.prop(
  "the displayed DID is clipped independently of the row name",
  [integer(520, 900)],
  ([width]) =>
    Effect.gen(function* longDid() {
      const did = `did:web:${"x".repeat(width)}.example.invalid`;

      const page = decoded({
        names: [{ did, document: doc(did), name: "fixture/long" }],
      });

      const rendered = yield* directoryPage(fake(page), {});
      expect(rendered).toContain(
        `- fixture/long · ${did.slice(0, 512)}… · non-retired`
      );
      expect(rendered).not.toContain(did);
    })
);

it.effect.prop(
  "a page with no local matches still exposes the server cursor and scanned count",
  [n],
  ([i]) =>
    Effect.gen(function* emptyFilteredPage() {
      const did = `did:web:item${i}.example.invalid`;

      const page = decoded({
        cursor: `cursor-${i}`,
        names: [{ did, document: doc(did), name: `other/row-${i}` }],
        scanned: i,
      });

      const rendered = yield* directoryPage(fake(page), {
        all: true,
        match: "fixture/",
      });

      expect(rendered).toContain(
        `0 shown · scanned ${i}\nMore to scan; continue with cursor: "cursor-${i}"`
      );
      expect(rendered).not.toContain("Retired hidden");
    })
);
