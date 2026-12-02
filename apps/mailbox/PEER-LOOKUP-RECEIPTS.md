# Peer lookup evidence

These operator routes use the existing mailbox service-auth audience (`${SERVICE_DID}#mailbox`), with `lxm` equal to the literal route name. They require `OPERATOR_DIDS`. They do not read candidate mailboxes, including to authenticate the operator. Normal peer lookup responses never include evidence.

| Method | Path | Input |
| --- | --- | --- |
| POST | `/xrpc/admin.armPeerLookupReceipts` | Signed arm grant |
| GET | `/xrpc/admin.getPeerLookupReceipts` | Exactly one `correlationId` query parameter |
| POST | `/xrpc/admin.closePeerLookupReceipts` | JSON with `correlationId` |

The signed arm grant and successful installation response have the same fields: `{grant: {correlationId, serviceDid, expiresAt, issuerCommit}, operatorDid, keyId, signature}`. The ID is 16–128 ASCII letters, digits, underscores or hyphens. `expiresAt` is an integer Unix epoch in milliseconds. `keyId` is the full operator DID followed by `#atproto`. Sign these UTF-8 bytes:

```ts
new TextEncoder().encode(
  "ratking.peer-lookup-arm.v1\n" +
    JSON.stringify([
      operatorDid,
      keyId,
      grant.correlationId,
      grant.serviceDid,
      grant.expiresAt,
      grant.issuerCommit,
    ])
);
```

The signature is unpadded base64url of the 64-byte low-S ES256 signature (`r || s`). The authenticated caller must be the grant's operator. The Issuer must be on the grant's commit. An install never replaces an existing window. Hand the successful response, not a locally prepared grant, to the bound service through operator tooling.

The bound service sends `x-ratking-lookup-correlation` and `x-ratking-lookup-kind` (`freshProbe` or `fixedFixture`) with its authenticated `getPeerDocument` request. The singleton independently checks the caller and live arm. The receipt write starts in `waitUntil` after the response is formed. The Issuer stores the slot provisionally and publishes the acknowledgement only after the Worker has seen the write succeed within the deadline. A late or unacknowledged slot cannot complete the window.

Read and close return exact rows and the window's `state`, `reason`, and fault `dispatch`. Close also counts as a read and prevents further captures. Only expired, explicitly closed windows whose rows were read are prunable after 14 days. A full table never evicts other evidence. `complete` means both slots were acknowledged, **not** that the test passed: the evidence consumer must still join the exact DID and kind to the two reviewed typed refusals and require `issuerNegative`, `dispatch: none`, `wake: none`, and the pinned commit in both rows. `bootstrapMemo: null` means the branch did not consult the memo. `wake` describes the hosted wake call, not the candidate mailbox activation measured by `dispatch`.
