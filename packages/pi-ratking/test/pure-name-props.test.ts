import { it } from "@effect/vitest";
import { Option, Schema } from "effect";
import { expect } from "vitest";

import {
  autoName,
  chooseName,
  interactiveSession,
  NAME_ENTRY,
  parentEntry,
  parseNameEntries,
  shouldRecord,
} from "../src/name.ts";
import { forkLabel } from "../src/session-parent.ts";

const serial = Schema.Int.check(
  Schema.isBetween({ maximum: 100_000, minimum: 1 })
);

const input = (n: number) => ({
  entries: [
    {
      name: `project/parent-${n}`,
      session: `old-${n}`,
      source: "env" as const,
    },
  ],
  env: Option.none<string>(),
  parentSession: `old-${n}`,
  session: `new-${n}`,
});

it.prop(
  "UUIDv7 names ignore the timestamp prefix but retain the random tail",
  [serial, serial],
  ([stamp, n]) => {
    const prefix = stamp.toString(16).padStart(8, "0");
    const tail = n.toString(16).padStart(12, "0");
    expect(autoName(`${prefix}-abcd-7123-8ABC-${tail}`)).toBe(
      `pi-71238abc${tail}`
    );
  }
);

it.prop("non-UUID session names use the short fallback", [serial], ([n]) => {
  const prefix = n.toString().padStart(8, "0");
  expect(autoName(`${prefix}-sample`)).toBe(`pi-${prefix}`);
});

it.prop(
  "a UI in an RPC session does not grant interactive naming",
  [Schema.Boolean],
  ([hasUI]) => {
    expect(interactiveSession({ hasUI, mode: "rpc" })).toBe(false);
  }
);

it.prop(
  "TUI mode grants interactive naming only with a UI",
  [Schema.Boolean],
  ([hasUI]) => {
    expect(interactiveSession({ hasUI, mode: "tui" })).toBe(hasUI);
  }
);

it.prop(
  "name history ignores entries belonging to another custom record kind",
  [serial],
  ([n]) => {
    const data = { name: `worker-${n}`, source: "env" };
    expect(
      parseNameEntries([
        { customType: `other-${n}`, data, type: "custom" },
        { customType: NAME_ENTRY, data, type: "custom" },
      ])
    ).toEqual([data]);
  }
);

it.prop(
  "a message payload masquerading as a name entry is ignored",
  [serial],
  ([n]) => {
    expect(
      parseNameEntries([
        {
          customType: NAME_ENTRY,
          data: { name: `worker-${n}`, source: "env" },
          type: "message",
        },
      ])
    ).toEqual([]);
  }
);

it.prop(
  "a parent lookup ignores more recent names owned by a different session",
  [serial],
  ([n]) => {
    const seed = input(n);
    expect(
      parentEntry(
        [
          ...seed.entries,
          { name: `other-${n}`, session: seed.session, source: "env" },
        ],
        seed.parentSession
      )
    ).toEqual(seed.entries[0]);
  }
);

it.prop(
  "an ordinary fork cannot inherit its parent's name from the environment",
  [serial],
  ([n]) => {
    expect(
      chooseName({ ...input(n), env: Option.some(`project/parent-${n}`) })
        .source
    ).toBe("forked");
  }
);

it.prop(
  "a successor authorized by its exact parent can take the environment name",
  [serial],
  ([n]) => {
    const seed = input(n);
    const env = Option.some(`project/parent-${n}`);
    expect(chooseName({ ...seed, env, succeeds: seed.parentSession })).toEqual({
      name: env,
      source: "env",
    });
  }
);

it.prop(
  "a successor marker for another session does not authorize identity reuse",
  [serial],
  ([n]) => {
    expect(
      chooseName({
        ...input(n),
        env: Option.some(`project/parent-${n}`),
        succeeds: `other-${n}`,
      }).source
    ).toBe("forked");
  }
);

it.prop(
  "a fork with its own explicit environment name does not create a derived name",
  [serial],
  ([n]) => {
    const env = Option.some(`project/worker-${n}`);
    expect(chooseName({ ...input(n), env })).toEqual({
      name: env,
      source: "env",
    });
  }
);

it.prop(
  "a resumed fork keeps its saved identity even under inherited environment",
  [serial],
  ([n]) => {
    const seed = input(n);
    const name = `project/fork-${n}`;
    expect(
      chooseName({
        ...seed,
        entries: [
          ...seed.entries,
          { name, session: seed.session, source: "forked" },
        ],
        env: Option.some(`project/parent-${n}`),
      })
    ).toEqual({ name: Option.some(name), source: "restored" });
  }
);

it.prop(
  "default history does not pin a resumed session's name",
  [serial],
  ([n]) => {
    const session = `session-${n}`;
    expect(
      chooseName({
        entries: [{ name: `old-${n}`, session, source: "default" }],
        env: Option.none(),
        session,
      })
    ).toEqual({ name: Option.none(), source: "default" });
  }
);

it.prop(
  "keeping the same name still records when moving to another session",
  [serial],
  ([n]) => {
    const entry = {
      name: `worker-${n}`,
      session: `old-${n}`,
      source: "env" as const,
    };

    expect(shouldRecord(entry, { ...entry, session: `new-${n}` })).toBe(true);
  }
);

it.prop(
  "replaying an already recorded name in the same session is a no-op",
  [serial],
  ([n]) => {
    const entry = {
      name: `worker-${n}`,
      session: `session-${n}`,
      source: "env" as const,
    };

    expect(shouldRecord(entry, { ...entry, source: "restored" })).toBe(false);
  }
);

it.prop(
  "an explicit name must be recorded even when it equals a past default",
  [serial],
  ([n]) => {
    const entry = {
      name: `worker-${n}`,
      session: `session-${n}`,
      source: "default" as const,
    };

    expect(shouldRecord(entry, { ...entry, source: "env" })).toBe(true);
  }
);

it.prop(
  "fork labels prefer configured labels over human session titles",
  [serial],
  ([n]) => {
    expect(
      forkLabel(Option.some(`literal-${n}`), `Title ${n}`, `session-${n}`)
    ).toBe(`literal-${n}`);
  }
);

it.prop(
  "an untitled session derives a bounded fork label from its ID",
  [serial],
  ([n]) => {
    const prefix = n.toString().padStart(6, "0");
    expect(forkLabel(Option.none(), undefined, `${prefix}-tail`)).toBe(
      `fork-${prefix}`
    );
  }
);
