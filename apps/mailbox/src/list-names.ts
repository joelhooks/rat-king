import * as GetStanding from "@rat-king/lexicon/identity.getStanding";
import * as ListNames from "@rat-king/lexicon/identity.listNames";
import * as ListRetired from "@rat-king/lexicon/identity.listRetired";
import type { XrpcFailure } from "@rat-king/lexicon/xrpc-failure";
import {
  Array as Arr,
  Clock,
  Context,
  Effect,
  Layer,
  Order,
  Schema,
} from "effect";

import { failure } from "./failure.ts";
import { AgentName } from "./issuer-policy.ts";
import type { PublicDocument } from "./issuer-policy.ts";
import { IssuerStore } from "./issuer-store.ts";
import type { HeldName, IssuedName, RetiredName } from "./issuer-store.ts";
import { observedStatus } from "./name-state.ts";
import { isoTime } from "./retirement.ts";

export const projectionViews = (value?: string) => {
  const enabled = new Set(value?.split(","));

  return {
    names: enabled.has("names"),
    retired: enabled.has("retired"),
    snapshot: enabled.has("snapshot"),
  };
};

export type ProjectionViews = ReturnType<typeof projectionViews>;

export const directoryMode = (configured?: string) => {
  if (configured === undefined) {
    return "bootstrap";
  }

  const { names, retired, snapshot } = projectionViews(configured);

  return names || retired || snapshot ? "projected" : "degraded";
};

export const isDirectoryMethod = (nsid: string) =>
  nsid === ListNames.Method.nsid ||
  nsid === ListRetired.Method.nsid ||
  nsid === GetStanding.Method.nsid;

export interface DirectorySources {
  readonly didTemplate?: string;
  readonly documents: ReadonlyMap<string, PublicDocument>;
  readonly omissions: Map<string, number>;
  readonly reserved: ReadonlySet<string>;
}

const isName = Schema.is(AgentName);

const byName = Order.mapInput(
  Order.String,
  (row: IssuedName | HeldName) => row.name
);

const OMISSION_LOG_MS = 3_600_000;

const omission = (
  row: HeldName,
  document: PublicDocument | undefined,
  sources: DirectorySources | undefined
) => {
  if (!isName(row.name)) {
    return "invalid name";
  }

  if (row.malformed === "standing") {
    return "malformed standing row";
  }

  if (document === undefined) {
    return row.malformed === "document"
      ? "malformed public document"
      : "no public document";
  }

  return sources?.reserved.has(row.name) === true &&
    !sources.documents.has(row.did)
    ? "reserved name with an unconfigured DID"
    : undefined;
};

const reportOmission = Effect.fn("Issuer.reportOmission")(
  function* reportOmission(
    omissions: Map<string, number>,
    did: string,
    reason: string,
    now: number
  ) {
    const last = omissions.get(did);

    if (last !== undefined && now - last < OMISSION_LOG_MS) {
      return;
    }

    omissions.set(did, now);
    yield* Effect.logWarning("Directory omits a held name").pipe(
      Effect.annotateLogs({ did, omitted: omissions.size, reason })
    );
  }
);

export const retiredOutput = (retired: RetiredName) => {
  const row = {
    by: retired.by,
    did: retired.did,
    name: retired.name,
    retiredAt: isoTime(retired.retiredAt),
  };

  if (retired.successor !== undefined) {
    Object.assign(row, { successor: retired.successor });
  }

  if (retired.updatedAt !== undefined) {
    Object.assign(row, { updatedAt: isoTime(retired.updatedAt) });
  }

  if (retired.observedAt !== undefined) {
    Object.assign(row, { observedAt: isoTime(retired.observedAt) });
  }

  return row;
};

const encodeListEntry = (
  row: Omit<IssuedName, "retired">,
  status: Status,
  projected: boolean
) => {
  const entry = { did: row.did, document: row.document, name: row.name };

  if (row.parent !== undefined) {
    Object.assign(entry, { parent: row.parent });
  }

  if (row.roleTarget) {
    Object.assign(entry, { roleTarget: true });
  }

  if (projected || status === "retired") {
    Object.assign(entry, { status });
  }

  if (projected && row.observation !== undefined) {
    Object.assign(entry, { observedAt: isoTime(row.observation.observedAt) });
  }

  return entry;
};

const rowStatus = (
  row: Pick<IssuedName, "observation"> & { readonly retired?: boolean },
  projected: boolean,
  now: number
) => {
  if (projected) {
    return observedStatus(row.observation, now);
  }

  return row.retired === true ? "retired" : "unknown";
};

type Status = ReturnType<typeof observedStatus>;

const listedDocument = Effect.fn("Issuer.listedDocument")(
  function* listedDocument(
    row: IssuedName | HeldName,
    status: Status,
    now: number,
    sources?: DirectorySources
  ) {
    const document = sources?.documents.get(row.did) ?? row.document;

    const omitted =
      "held" in row ? omission(row, document, sources) : undefined;

    if (omitted === undefined) {
      return document ?? null;
    }

    if (sources !== undefined && status !== "retired") {
      yield* reportOmission(sources.omissions, row.did, omitted, now);
    }

    return null;
  }
);

const wanted = (params: ListNames.ParamsValue, status: Status) =>
  params.all === true ||
  (params.status?.split(",").includes(status) ?? status !== "retired");

const enumeratePage = Effect.fn("Issuer.enumeratePage")(function* enumeratePage(
  params: ListNames.ParamsValue,
  projected: boolean,
  sources?: DirectorySources
) {
  const store = yield* IssuerStore;
  const now = yield* Clock.currentTimeMillis;
  const limit = params.limit ?? ListNames.Method.defaults.limit;
  const found: ReturnType<typeof encodeListEntry>[] = [];
  let cursor = params.cursor ?? "";

  const template = sources?.didTemplate;

  const outside =
    template === undefined
      ? []
      : yield* store.transaction((tx) =>
          tx.heldNames(cursor, 201, template, params.match)
        );

  let scanned = 0;
  let more = true;

  while (more && found.length <= limit && scanned < 200) {
    const size = Math.min(limit + 1 - found.length, 200 - scanned);
    const after = cursor;

    const issued = yield* store.transaction((tx) =>
      tx.names(after, size + 1, "all", params.match)
    );

    const candidates = Arr.sort(
      [...issued, ...outside.filter(({ name }) => name > after)],
      byName
    ).slice(0, size + 1);

    const batch = candidates.slice(0, size);
    more = candidates.length > size;

    for (const candidate of batch) {
      const status = rowStatus(candidate, projected, now);

      const document = yield* listedDocument(candidate, status, now, sources);

      if (document !== null && wanted(params, status)) {
        found.push(
          encodeListEntry({ ...candidate, document }, status, projected)
        );
      }
    }

    scanned += batch.length;
    cursor = batch.at(-1)?.name ?? cursor;
  }

  const names = found.slice(0, limit);
  const page = { names, scanned };
  const last = names.at(-1)?.name;

  if (found.length > limit && last !== undefined) {
    return { ...page, cursor: last };
  }

  return more ? { ...page, cursor } : page;
});

interface Enumeration {
  readonly getStanding: (
    params: GetStanding.ParamsValue
  ) => Effect.Effect<GetStanding.OutputValue, XrpcFailure>;
  readonly listNames: (
    params: ListNames.ParamsValue
  ) => Effect.Effect<ListNames.OutputValue, XrpcFailure>;
  readonly listRetired: (
    params: ListRetired.ParamsValue
  ) => Effect.Effect<ListRetired.OutputValue, XrpcFailure>;
}

export class IssuerEnumeration extends Context.Service<
  IssuerEnumeration,
  Enumeration
>()("mailbox/IssuerEnumeration") {}

export const enumeration = (
  views: ProjectionViews,
  sources?: DirectorySources
): Layer.Layer<IssuerEnumeration, never, IssuerStore> =>
  Layer.effect(
    IssuerEnumeration,
    Effect.gen(function* makeEnumeration() {
      const store = yield* IssuerStore;

      return IssuerEnumeration.of({
        getStanding: Effect.fn("Issuer.getStanding")(function* getStanding({
          did,
        }) {
          const now = yield* Clock.currentTimeMillis;

          const { identified, observation, retired } = yield* store.transaction(
            (tx) => ({
              identified:
                sources?.documents.has(did) === true || tx.identified(did),
              observation: views.names ? tx.observation(did) : undefined,
              retired: tx.retiredDid(did) !== undefined,
            })
          );

          const row =
            observation === undefined ? { retired } : { observation, retired };

          const standing = {
            did,
            status: identified ? rowStatus(row, views.names, now) : "notFound",
          };

          if (observation !== undefined) {
            Object.assign(standing, {
              observedAt: isoTime(observation.observedAt),
            });
          }

          return yield* Schema.decodeUnknownEffect(GetStanding.Output)(
            standing
          ).pipe(Effect.mapError(() => failure("MailboxUnavailable", 503)));
        }),
        listNames: Effect.fn("Issuer.listNames")(function* listNames(params) {
          const projected =
            params.snapshot === true ? views.snapshot : views.names;

          const page = yield* enumeratePage(
            params,
            projected,
            projected && params.snapshot !== true ? sources : undefined
          ).pipe(Effect.provideService(IssuerStore, store));

          return yield* Schema.decodeUnknownEffect(ListNames.Output)(page).pipe(
            Effect.mapError(() => failure("MailboxUnavailable", 503))
          );
        }),
        listRetired: Effect.fn("Issuer.listRetired")(
          function* listRetired(params) {
            const limit = params.limit ?? ListRetired.Method.defaults.limit;

            const rows = yield* store.transaction((tx) =>
              (params.snapshot === true ? views.snapshot : views.retired)
                ? tx.projectedRetirements(params.cursor ?? "", limit + 1)
                : tx.retired(params.cursor ?? "", limit + 1)
            );

            const page = rows.slice(0, limit);
            const last = page.at(-1);
            const retired = page.map(retiredOutput);

            const encoded =
              rows.length > limit && last !== undefined
                ? { cursor: last.name, retired }
                : { retired };

            return yield* Schema.decodeUnknownEffect(ListRetired.Output)(
              encoded
            ).pipe(Effect.mapError(() => failure("MailboxUnavailable", 503)));
          }
        ),
      });
    })
  );
