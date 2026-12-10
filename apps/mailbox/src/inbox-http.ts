import * as Admission from "@rat-king/lexicon/mailbox.getAdmission";
import * as Page from "@rat-king/lexicon/mailbox.listPage";
import * as Mark from "@rat-king/lexicon/mailbox.markRead";
import { Effect, Schema } from "effect";

import { getAdmission, mayReadAdmission } from "./admission-read.ts";
import type { Bindings } from "./bindings.ts";
import { checkRecipientRegistration, didAllowlist } from "./documents.ts";
import { failure } from "./failure.ts";
import { listPage, markRead } from "./inbox-page.ts";
import type { MailboxStore } from "./store.ts";
import { trafficDid } from "./traffic-store.ts";

interface InboxReply {
  readonly body: string;
  readonly status: number;
}

export const inboxMethods = [Admission.Method, Page.Method, Mark.Method];

const relayInbox = Effect.fn("Mailbox.relayInbox")(function* relayInbox(
  env: Bindings,
  nsid: string,
  input: { readonly recipientDid: string },
  issuer: string
) {
  const response = yield* Effect.tryPromise({
    catch: () => failure("MailboxUnavailable", 503),
    try: (): PromiseLike<InboxReply> =>
      env.MAILBOX.getByName(input.recipientDid).inbox(
        nsid,
        JSON.stringify(input),
        issuer
      ),
  });

  return new Response(response.body, {
    headers: {
      "cache-control": "no-store",
      "content-type": "application/json",
    },
    status: response.status,
  });
});

const admissionRequest = Effect.fn("Mailbox.admissionRequest")(
  function* admissionRequest(url: URL, env: Bindings, issuer: string) {
    const ref = yield* Admission.decodeParams([
      ...url.searchParams.entries(),
    ]).pipe(Effect.mapError(() => failure("InvalidRequest")));

    if (!mayReadAdmission(ref, issuer)) {
      return yield* failure("Forbidden", 403);
    }

    if (issuer !== ref.recipientDid) {
      yield* checkRecipientRegistration(env, ref.recipientDid).pipe(
        Effect.mapError((error) =>
          error.error === "NotRegistered"
            ? failure("AdmissionNotFound", 404)
            : error
        )
      );
    }

    return yield* relayInbox(env, Admission.Method.nsid, ref, issuer);
  }
);

const parseMark = Effect.fn("Mailbox.parseMarkRead")(function* parseMark(
  request: Request
) {
  if (
    request.headers.get("content-type")?.split(";")[0] !== "application/json"
  ) {
    return yield* failure("InvalidRequest");
  }

  return yield* Effect.tryPromise({
    catch: () => failure("InvalidRequest"),
    try: request.text.bind(request),
  }).pipe(
    Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Mark.Input))),
    Effect.mapError(() => failure("InvalidRequest"))
  );
});

export const inboxRequest = Effect.fn("Mailbox.inboxRequest")(
  function* inboxRequest(
    request: Request,
    env: Bindings,
    nsid: string,
    issuer: string
  ) {
    const method = inboxMethods.find((candidate) => candidate.nsid === nsid);

    if (method === undefined || request.method !== method.method) {
      return yield* failure("InvalidRequest");
    }

    if (method.nsid === Admission.Method.nsid) {
      return yield* admissionRequest(new URL(request.url), env, issuer);
    }

    const authorized =
      method.nsid === Mark.Method.nsid
        ? didAllowlist(env.OPERATOR_DIDS).includes(issuer)
        : true;

    if (!authorized) {
      return yield* failure("Forbidden", 403);
    }

    const input = yield* method.nsid === Mark.Method.nsid
      ? parseMark(request)
      : Page.decodeParams([
          ...new URL(request.url).searchParams.entries(),
        ]).pipe(Effect.mapError(() => failure("InvalidRequest")));

    const { recipientDid } = input;

    if (
      recipientDid === trafficDid ||
      (method.nsid === Page.Method.nsid && issuer !== recipientDid)
    ) {
      return yield* failure("Forbidden", 403);
    }

    return yield* relayInbox(env, method.nsid, input, issuer);
  }
);

export const runInbox = Effect.fn("Mailbox.runInbox")(
  function* runInbox(
    nsid: string,
    input: string,
    issuer: string,
    operators: readonly string[]
  ) {
    if (nsid === Mark.Method.nsid) {
      const params = yield* Schema.decodeEffect(
        Schema.fromJsonString(Mark.Input)
      )(input).pipe(Effect.mapError(() => failure("InvalidRequest")));

      return yield* markRead(params, issuer, operators).pipe(
        Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(Mark.Output)))
      );
    }

    if (nsid === Admission.Method.nsid) {
      const ref = yield* Schema.decodeEffect(
        Schema.fromJsonString(Admission.Params)
      )(input).pipe(Effect.mapError(() => failure("InvalidRequest")));

      return yield* getAdmission(ref, issuer).pipe(
        Effect.flatMap(
          Schema.encodeEffect(Schema.fromJsonString(Admission.Output))
        )
      );
    }

    if (nsid !== Page.Method.nsid) {
      return yield* failure("InvalidRequest");
    }

    const params = yield* Schema.decodeEffect(
      Schema.fromJsonString(Page.Params)
    )(input).pipe(Effect.mapError(() => failure("InvalidRequest")));

    return yield* listPage(params, issuer).pipe(
      Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(Page.Output)))
    );
  },
  (effect): Effect.Effect<string, ReturnType<typeof failure>, MailboxStore> =>
    effect.pipe(
      Effect.catchTag("SchemaError", () =>
        Effect.fail(failure("MailboxUnavailable", 503))
      )
    )
);
