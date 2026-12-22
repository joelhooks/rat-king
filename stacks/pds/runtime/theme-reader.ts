import assert from "node:assert/strict";

import { Lexicons, parseLexiconDoc } from "@atproto/lexicon";

import { field, getLexicon, textField, xrpc } from "./local.ts";

export const readTheme = async (
  origin: string,
  authorities: ReadonlyMap<string, string>,
  repo: string,
  collection: string,
  rkey: string
) => {
  assert.match(
    rkey,
    /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/u
  );
  const domain = collection.split(".").slice(0, -1).toReversed().join(".");
  const publisher = authorities.get(`_lexicon.${domain}`);
  assert.ok(
    publisher !== undefined,
    "No fixture authority for the theme schema"
  );
  const schema = await getLexicon(origin, publisher, collection);
  const reader = new Lexicons([parseLexiconDoc(schema.value)]);

  const result = await xrpc(origin, "com.atproto.repo.getRecord", {
    query: { collection, repo, rkey },
  });

  assert.equal(textField(result, "uri"), `at://${repo}/${collection}/${rkey}`);
  const value = reader.assertValidRecord(collection, field(result, "value"));

  return { cid: textField(result, "cid"), schema, value };
};
