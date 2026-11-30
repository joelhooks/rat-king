/* oxlint-disable eslint/max-classes-per-file -- The enrol handler owns its settings port and its refusal error. */
import {
  Console,
  Context,
  DateTime,
  Effect,
  Option,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import type { HttpServerRequest } from "effect/http";
import { HttpServerResponse } from "effect/http";

import { decodeKeys, PROBE_HEADER } from "./contract.ts";
import type { KitManifestValue } from "./contract.ts";
import { admit, Limit, Whois } from "./gate.ts";
import type { GatePolicy, PeerValue } from "./gate.ts";
import { enrol } from "./rotation.ts";
import type { RotationPolicy } from "./rotation.ts";

export const BODY_LIMIT = 4096;

export interface EnrolSettingsValue {
  readonly bootstrap: string;
  readonly boxConfig: Readonly<Record<string, Schema.Json>>;
  readonly enrolLock: Semaphore.Semaphore;
  readonly gate: GatePolicy;
  readonly kit: Uint8Array;
  readonly manifest: KitManifestValue;
  readonly node: Option.Option<Uint8Array>;
  readonly rotation: RotationPolicy;
}

export class EnrolSettings extends Context.Service<
  EnrolSettings,
  EnrolSettingsValue
>()("grokbox/EnrolSettings") {}

class Refused extends Schema.TaggedError<Refused>()("Refused", {
  error: Schema.String,
  reason: Schema.String,
  status: Schema.Int,
}) {}

const refuse = (status: number, error: string, reason: string) =>
  new Refused({ error, reason, status });

const refusalScript = (refusal: Refused) =>
  `#!/bin/sh\nprintf '%s\\n' 'failed: enrol: ${`${refusal.error}: ${refusal.reason}`.replaceAll(/[^A-Za-z0-9 .,:;/_@+=-]/gu, "")}'\nexit 1\n`;

const readBody = Effect.fn("Grokbox.readBody")(function* readBody(
  request: HttpServerRequest.HttpServerRequest
) {
  const chunks: Uint8Array[] = [];

  let size = 0;

  yield* request.stream.pipe(
    Stream.runForEach((chunk) => {
      size += chunk.byteLength;

      if (size > BODY_LIMIT) {
        return Effect.fail(refuse(413, "TooLarge", "body over 4 KiB"));
      }

      chunks.push(chunk);

      return Effect.void;
    }),
    Effect.mapError((error) =>
      Schema.is(Refused)(error)
        ? error
        : refuse(400, "InvalidRequest", "unreadable body")
    )
  );

  return new TextDecoder().decode(Buffer.concat(chunks));
});

const routeOf = (method: string, path: string, manifest: KitManifestValue) => {
  if (method === "GET" && path === "/probe") {
    return Option.some("probe");
  }

  if (method === "GET" && path === "/bootstrap") {
    return Option.some("bootstrap");
  }

  if (method === "GET" && path === `/kit/${manifest.kit}.tgz`) {
    return Option.some("kit");
  }

  if (method === "GET" && path === `/node/${manifest.node.sha256}.tar.gz`) {
    return Option.some("node");
  }

  if (method === "POST" && path === "/enrol") {
    return Option.some("enrol");
  }

  return Option.none();
};

const enrolRoute = Effect.fn("Grokbox.enrolRoute")(function* enrolRoute(
  request: HttpServerRequest.HttpServerRequest,
  settings: EnrolSettingsValue,
  stableId: string | undefined
) {
  const text = yield* readBody(request);

  const keys = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Json)
  )(text).pipe(
    Effect.flatMap(decodeKeys),
    Effect.mapError(() =>
      refuse(
        400,
        "InvalidRequest",
        "body must be exactly two public P-256 JWKs"
      )
    )
  );

  const outcome = yield* enrol(settings.rotation, keys, stableId).pipe(
    Semaphore.withPermit(settings.enrolLock),
    Effect.catchTags({
      KeyRetired: (error) =>
        Effect.fail(
          refuse(
            409,
            "KeyRetired",
            `this key belonged to ${error.row}, which was rotated out; generate a new key`
          )
        ),
      LedgerError: (error) =>
        Effect.fail(refuse(500, "LedgerFailed", error.reason)),
      RegistrarError: (error) =>
        Effect.fail(refuse(502, "IssuerRefused", error.reason)),
    })
  );

  const { nodeChanged, ...answer } = outcome;

  return {
    body: { ...answer, config: settings.boxConfig },
    outcome: `${outcome.rotated ? "rotated" : "repeat"} ${outcome.name} forwarding=${outcome.forwarding === "ok" ? "ok" : "pending"}${nodeChanged ? " node-changed" : ""}`,
  };
});

export const handle = Effect.fn("Grokbox.handle")(function* handle(
  request: HttpServerRequest.HttpServerRequest
) {
  const settings = yield* EnrolSettings;

  const path = new URL(request.url, "http://invented.example").pathname;

  const peer = yield* Option.match(request.peerAddress, {
    onNone: () => Effect.succeedNone,
    onSome: (address) => Whois.use((whois) => whois.lookup(address)),
  });

  const node = Option.match(peer, {
    onNone: () => "unknown",
    onSome: (value) => value.node,
  });

  const stableId = Option.getOrUndefined(
    Option.flatMapNullishOr(peer, (value: PeerValue) => value.stableId)
  );

  const log = (status: number, outcome: string) =>
    Effect.gen(function* line() {
      yield* Console.error(
        JSON.stringify({
          at: DateTime.formatIso(yield* DateTime.now),
          method: request.method,
          node,
          outcome,
          path: path.length > 80 ? path.slice(0, 80) : path,
          stableId: stableId ?? "unknown",
          status,
        })
      );
    });

  const served = Effect.gen(function* served() {
    const refusal = admit(settings.gate, peer);

    if (Option.isSome(refusal)) {
      return yield* refuse(403, "Forbidden", refusal.value);
    }

    const route = yield* Option.match(
      routeOf(request.method, path, settings.manifest),
      {
        onNone: () => Effect.fail(refuse(404, "NotFound", "no such route")),
        onSome: Effect.succeed,
      }
    );

    if (!(yield* Limit.use((limit) => limit.take(route)))) {
      return yield* refuse(429, "RateLimited", `too many ${route} calls`);
    }

    if (route === "probe") {
      return {
        outcome: "probe",
        response: HttpServerResponse.empty({
          headers: { [PROBE_HEADER]: "1" },
          status: 204,
        }),
      };
    }

    if (route === "bootstrap") {
      return {
        outcome: "served bootstrap",
        response: HttpServerResponse.text(settings.bootstrap, {
          contentType: "text/x-shellscript",
        }),
      };
    }

    if (route === "kit") {
      return {
        outcome: "served kit",
        response: HttpServerResponse.uint8Array(settings.kit, {
          contentType: "application/gzip",
        }),
      };
    }

    if (route === "node") {
      const tarball = yield* Option.match(settings.node, {
        onNone: () =>
          Effect.fail(refuse(404, "NotFound", "node tarball not configured")),
        onSome: Effect.succeed,
      });

      return {
        outcome: "served node",
        response: HttpServerResponse.uint8Array(tarball, {
          contentType: "application/gzip",
        }),
      };
    }

    const enrolled = yield* enrolRoute(request, settings, stableId);

    return {
      outcome: enrolled.outcome,
      response: HttpServerResponse.jsonUnsafe(enrolled.body),
    };
  });

  return yield* served.pipe(
    Effect.tap(({ outcome, response }) => log(response.status, outcome)),
    Effect.map(({ response }) => response),
    Effect.catchTag("Refused", (refusal) =>
      log(refusal.status, `${refusal.error}: ${refusal.reason}`).pipe(
        Effect.as(
          path === "/bootstrap"
            ? HttpServerResponse.text(refusalScript(refusal), {
                contentType: "text/x-shellscript",
              })
            : HttpServerResponse.jsonUnsafe(
                { error: refusal.error, reason: refusal.reason },
                { status: refusal.status }
              )
        )
      )
    )
  );
});
