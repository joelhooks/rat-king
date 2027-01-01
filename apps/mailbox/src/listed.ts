import type { Listing } from "./store.ts";

export const pastDue = (expiresAt: string | undefined, now: number) =>
  expiresAt !== undefined && Date.parse(expiresAt) <= now;

export const listingTest = (mark: typeof Listing.Type | undefined) => {
  const exceptions = new Set(mark?.exceptions);

  return (seq: number, expiresAt: string | undefined) =>
    mark !== undefined &&
    seq <= mark.throughSeq &&
    !pastDue(expiresAt, mark.listedAt) &&
    !exceptions.has(seq);
};
