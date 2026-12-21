import { Inbox, RatKing } from "@rat-king/ratking-client";
import * as facade from "@rat-king/ratking-client/ratking";
import { expect, it } from "vitest";

it("shares the same service tags through the package root and the ratking subpath", () => {
  expect(RatKing).toBe(facade.RatKing);
  expect(Inbox).toBe(facade.Inbox);
  expect(RatKing.key).not.toBe(Inbox.key);
});
