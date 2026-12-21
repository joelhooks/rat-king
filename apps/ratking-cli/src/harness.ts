import { Settings } from "@rat-king/ratking-client/config";
import {
  AgentName,
  canonicalName,
  isReserved,
} from "@rat-king/ratking-client/name";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  foreignSessionMarkers,
  piSessionStamp,
} from "../../../packages/pi-ratking/src/shell-identity.ts";
import { Usage } from "./faults.ts";

const envText = (key: string) =>
  Config.option(Config.String(key)).pipe(
    Effect.map(Option.map((value) => value.trim())),
    Effect.map(Option.filter((value) => value !== "")),
    Effect.orElseSucceed(Option.none<string>),
    Effect.map(Option.getOrUndefined)
  );

export const inheritedName = envText("RATKING_NAME");

export interface Harness {
  readonly kind: (typeof foreignSessionMarkers)[number][0] | "pi";
  readonly session: string;
}

export const detectHarness = Effect.fn("RatkingCli.detectHarness")(
  function* detectHarness() {
    for (const [kind, key] of foreignSessionMarkers) {
      const session = yield* envText(key);

      if (session !== undefined) {
        return { kind, session } satisfies Harness;
      }
    }

    const stamp = yield* envText(piSessionStamp);

    const session = yield* envText("PI_SESSION_ID");

    return stamp !== undefined && session !== undefined && stamp !== session
      ? ({ kind: "pi", session } satisfies Harness)
      : null;
  }
);

const isName = Schema.is(AgentName);

export const shellSession = Effect.gen(function* shellSession() {
  return (
    (yield* detectHarness())?.session ??
    (yield* envText(piSessionStamp)) ??
    (yield* envText("PI_SESSION_ID"))
  );
});

export const derivedHarnessName = (inherited: string, harness: Harness) =>
  Effect.gen(function* derive() {
    const [scope] = inherited.split("/", 1);

    if (
      scope === undefined ||
      inherited === "off" ||
      !isName(`${scope}/fixture`)
    ) {
      return null;
    }

    const digest = yield* Effect.promise(
      crypto.subtle.digest.bind(
        crypto.subtle,
        "SHA-256",
        new TextEncoder().encode(harness.session)
      )
    );

    const id = yield* Schema.encodeEffect(Schema.Uint8ArrayFromHex)(
      new Uint8Array(digest).subarray(0, 10)
    ).pipe(Effect.orDie);

    return `${scope}/${harness.kind}-${id}`;
  });

export interface Signer {
  readonly derived: boolean;
  readonly name: string;
}

export const harnessSelection = Effect.fn("RatkingCli.harnessSelection")(
  function* harnessSelection(
    inherited: string | undefined,
    as: Option.Option<string>
  ) {
    if (inherited === undefined) {
      return null;
    }

    const harness = yield* detectHarness();

    if (harness === null) {
      return null;
    }

    const { reserved } = yield* Settings;

    const desk = canonicalName(reserved, inherited);

    const own = yield* derivedHarnessName(desk, harness);

    const usable = own !== null && own !== desk && !isReserved(reserved, own);

    const requested = Option.isSome(as)
      ? canonicalName(reserved, as.value)
      : undefined;

    if (requested === desk) {
      return yield* new Usage({
        accepted: usable ? own : "a distinct name whose key this machine holds",
        fix: usable
          ? `drop --as; ratking signs as ${own} here`
          : "use a distinct --as with a key held on this machine",
        reason: `${harness.kind} cannot use --as ${desk}${usable ? `; this session signs as ${own}` : ""}`,
      });
    }

    if (Option.isSome(as) && (!usable || requested !== own)) {
      return { derived: false, name: as.value } satisfies Signer;
    }

    if (!usable) {
      yield* Console.error(
        `🐀 No usable derived name for ${harness.kind}; using inherited name ${desk}. Set a project-scoped RATKING_NAME to sign separately.`
      );

      return { derived: false, name: inherited } satisfies Signer;
    }

    return { derived: true, name: own } satisfies Signer;
  }
);

export const guardHarnessAs = (as: Option.Option<string>) =>
  Option.isSome(as)
    ? inheritedName.pipe(
        Effect.flatMap((inherited) => harnessSelection(inherited, as)),
        Effect.asVoid
      )
    : Effect.void;
