import { Option } from "effect";
import type { Effect } from "effect";

import { senderText } from "./sender-text.ts";

const ALPHABET = "234567abcdefghijklmnopqrstuvwxyz";

const VARIANTS = 1000 * 1024;

const AHEAD_MS = 60_000;

const OWN_MARK = "@";

export interface MailRef {
  readonly did: string;
  readonly id: string;
  readonly sharedId?: string;
}

export interface ShownAs {
  readonly did?: string;
  readonly name?: string;
}

export type ShownBy = (id: string) => Effect.Effect<ShownAs | undefined>;

const millisOf = (id: string) => {
  let number = 0n;

  for (const letter of id) {
    number = number * 32n + BigInt(Math.max(0, ALPHABET.indexOf(letter)));
  }

  return Number(number / BigInt(VARIANTS));
};

const TID = /^[2-7a-j][2-7a-z]{12}$/u;

export const sentAt = (id: string) =>
  TID.test(id) ? Option.some(millisOf(id)) : Option.none<number>();

export const shownId = (id: string | undefined) =>
  id !== undefined && TID.test(id) ? id : undefined;

export const fromTheFuture = (id: string, now: number) =>
  millisOf(id) > now + AHEAD_MS;

export const mailKey = (did: string, id: string) => JSON.stringify([did, id]);

export const localId = (id: string, did: string) => `${id}${OWN_MARK}${did}`;

export const refParts = (
  ref: string
): { readonly did?: string; readonly id: string } => {
  const at = ref.indexOf(OWN_MARK);

  return at === -1
    ? { id: ref }
    : { did: ref.slice(at + OWN_MARK.length), id: ref.slice(0, at) };
};

export const realId = (mail: Pick<MailRef, "id" | "sharedId">) =>
  mail.sharedId ?? mail.id;

export const wireId = (record: {
  readonly id: string;
  readonly originalId?: string;
  readonly sharedId?: string;
}) => record.originalId ?? realId(record);

export const oneEach = <A>(
  items: readonly A[],
  ref: string,
  mailOf: (item: A) => MailRef
): readonly A[] => {
  const { did, id } = refParts(ref);
  const senders = new Map<string, A>();

  for (const item of items) {
    const mail = mailOf(item);

    if (
      realId(mail) === id &&
      (did === undefined || mail.did === did) &&
      !senders.has(mail.did)
    ) {
      senders.set(mail.did, item);
    }
  }

  return [...senders.values()];
};

export const CLOSED = "this one can't be opened here";

export const unopened = (
  ref: string,
  found: readonly MailRef[],
  unreadable: readonly { readonly id: string; readonly senderDid: string }[]
): readonly (MailRef & { readonly from: string })[] => {
  const known = new Set(found.map(({ did }) => did));
  const others: (MailRef & { readonly from: string })[] = [];

  for (const { id, senderDid } of unreadable) {
    if (id === ref && !known.has(senderDid)) {
      known.add(senderDid);
      others.push({ did: senderDid, from: `${senderDid}; ${CLOSED}`, id });
    }
  }

  return others;
};

export const sharedReason = (
  id: string,
  mails: readonly (MailRef & {
    readonly from: string;
    readonly verified?: boolean;
  })[]
) =>
  `Id ${id} doesn't clearly belong to one message. Use the id of the one you mean: ${mails
    .map(
      (mail) =>
        `${localId(realId(mail), mail.did)} (from ${senderText({ did: mail.did, from: mail.from, verified: mail.verified })})`
    )
    .join(", ")}`;
