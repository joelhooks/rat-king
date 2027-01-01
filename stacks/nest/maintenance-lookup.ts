import { Cause, Effect, Result, Schema, Stream } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ListNames from "../../packages/lexicon/src/identity.listNames.ts";
import { Transport } from "../../packages/lexicon/src/transport.ts";
import {
  Document,
  transportLayer,
} from "../../packages/mailbox-client/src/index.ts";
import type { IdentityValue } from "../../packages/mailbox-client/src/index.ts";
import type { Resolved } from "../../packages/ratking-client/src/directory.ts";
import { LookupTrouble } from "./alarm-heartbeat-schema.ts";
import { FleetError } from "./stage-config.ts";

const pageSize = 20;

const pageBudget = 4;

const PREFIX = "Maintenance recipient lookup unavailable: ";

const unavailable = (trouble: typeof LookupTrouble.Type) =>
  new FleetError({ reason: `${PREFIX}${trouble}` });

export const lookupTrouble = (failure: {
  readonly _tag: string;
}): typeof LookupTrouble.Type => {
  if (Cause.isTimeoutError(failure)) {
    return "no answer in time";
  }

  const kind = Schema.is(FleetError)(failure)
    ? failure.reason.replace(PREFIX, "")
    : "";

  return Schema.is(LookupTrouble)(kind) ? kind : "unknown";
};

const unreadable = () => unavailable("unreadable answer");

export const findMaintenanceRecipient = Effect.fn("Maintenance.lookup")(
  function* findMaintenanceRecipient(
    name: string
  ): Effect.fn.Return<Resolved | null, FleetError, Transport> {
    const transport = yield* Transport;
    let cursor: string | undefined;

    for (let page = 0; page < pageBudget; page += 1) {
      const query = { all: true, limit: pageSize, match: name };

      const response = yield* transport
        .request({
          input: undefined,
          method: "GET",
          nsid: ListNames.Method.nsid,
          params: cursor === undefined ? query : { ...query, cursor },
        })
        .pipe(Effect.mapError(() => unavailable("no connection")));

      if (response.status !== 200) {
        return yield* unavailable("refused");
      }

      if (response.kind !== "json") {
        return yield* unreadable();
      }

      const body = yield* Schema.decodeUnknownEffect(ListNames.Output)(
        response.body
      ).pipe(Effect.mapError(unreadable));

      const matches = body.names.filter((row) => row.name === name);
      const [match] = matches;

      if (
        body.names.length > pageSize ||
        matches.length > 1 ||
        (body.cursor !== undefined && body.cursor <= (cursor ?? ""))
      ) {
        return yield* unreadable();
      }

      if (match !== undefined) {
        const document = yield* Schema.decodeUnknownEffect(Document)(
          match.document
        ).pipe(Effect.mapError(unreadable));

        if (document.id !== match.did) {
          return yield* unreadable();
        }

        return match.status === "retired"
          ? null
          : { did: match.did, document, name };
      }

      if (body.cursor === undefined) {
        return null;
      }

      ({ cursor } = body);
    }

    return yield* unreadable();
  },
  (effect) =>
    effect.pipe(
      Effect.timeout("4 seconds"),
      Effect.catchTag("TimeoutError", () =>
        Effect.fail(unavailable("no answer in time"))
      )
    )
);

const boundedResponse = Effect.fn("Maintenance.directoryResponse")(
  function* boundedResponse(response: HttpClientResponse.HttpClientResponse) {
    const empty = () =>
      HttpClientResponse.fromWeb(
        response.request,
        new Response(null, { status: response.status })
      );

    if (response.status !== 200) {
      return empty();
    }

    let size = 0;
    let text = "";
    const decoder = new TextDecoder();

    const read = yield* Stream.runForEach(response.stream, (chunk) =>
      Effect.suspend(() => {
        size += chunk.byteLength;

        if (size > 256 * 1024) {
          return Effect.fail("Oversized mailbox reply" as const);
        }

        text += decoder.decode(chunk, { stream: true });

        return Effect.void;
      })
    ).pipe(Effect.result);

    if (Result.isFailure(read)) {
      return read.failure === "Oversized mailbox reply"
        ? empty()
        : yield* Effect.fail(read.failure);
    }

    return HttpClientResponse.fromWeb(
      response.request,
      new Response(text + decoder.decode())
    );
  }
);

const boundedMailbox =
  (endpoint: string, serviceDid: string, identity: IdentityValue) =>
  <A, E>(request: Effect.Effect<A, E, Transport>) =>
    request.pipe(
      Effect.provide(
        transportLayer(
          endpoint,
          `${serviceDid.replace(/#mailbox$/u, "")}#mailbox`,
          identity
        )
      ),
      Effect.provideServiceEffect(
        HttpClient.HttpClient,
        HttpClient.HttpClient.use((http) =>
          Effect.succeed(
            HttpClient.transformResponse(http, Effect.flatMap(boundedResponse))
          )
        )
      )
    );

export const maintenanceRecipient = (
  endpoint: string,
  serviceDid: string,
  identity: IdentityValue,
  name: string
) =>
  findMaintenanceRecipient(name).pipe(
    boundedMailbox(endpoint, serviceDid, identity)
  );

export const readHostedStatus = (
  endpoint: string,
  serviceDid: string,
  identity: IdentityValue,
  did: string
) =>
  Transport.use((transport) =>
    transport.request({
      input: undefined,
      method: "GET",
      nsid: "sh.mschf.ratking.agent.status",
      params: { did },
    })
  ).pipe(boundedMailbox(endpoint, serviceDid, identity));
