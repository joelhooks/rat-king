# Peer lookup evidence

These operator routes use the existing mailbox service-auth audience (`${SERVICE_DID}#mailbox`), with `lxm` equal to the literal route name. They require `OPERATOR_DIDS` and the shared `did:web` service authentication. Other allowlisted DID methods fail with `UnsupportedOperatorDid`. They do not read candidate mailboxes, including to authenticate the operator. Normal peer lookup responses never include evidence.

| Method | Path | Input |
| --- | --- | --- |
| POST | `/xrpc/admin.armPeerLookupReceipts` | Signed arm grant |
| GET | `/xrpc/admin.getPeerLookupReceipts` | Exactly one `correlationId` query parameter |
| POST | `/xrpc/admin.closePeerLookupReceipts` | JSON with `correlationId` |

The signed arm grant and successful installation response have the same fields: `{grant: {correlationId, serviceDid, expiresAt, issuerCommit}, operatorDid, keyId, signature}`. The ID is 16–128 ASCII letters, digits, underscores or hyphens. `expiresAt` is an integer Unix epoch in milliseconds and must be no more than 30 minutes in the future. `issuerCommit` is the full 40-character Git commit SHA. `keyId` is the full operator DID followed by `#atproto`. Sign these UTF-8 bytes:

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

The signature is unpadded base64url of the 64-byte low-S ES256 signature (`r || s`). The authenticated caller must be the grant's operator. The Issuer must be on the grant's commit. The operator's signed service DID pins the one allowed evidence caller. An install never replaces an existing correlation and returns `409 Conflict` for a duplicate. A Worker without a background context refuses to arm with `EvidenceContextMissing`. Hand the successful response, not a locally prepared grant, to the bound service through operator tooling.

The bound service sends `x-ratking-lookup-correlation` and `x-ratking-lookup-kind` (`freshProbe` or `fixedFixture`) with its authenticated `getPeerDocument` request. After the response is formed, `waitUntil` lets the singleton check the authenticated caller and live arm and reserve the slot durably. A tagged request adds no awaited receipt RPC. The Issuer uses its own clock for the two-second deadline from reservation; `completedAt` is evidence metadata, not a deadline. The Worker stages and confirms the receipt, then seals it only after it observes a successful confirm. An outstanding slot cannot be replaced. If acknowledgement or invalidation is lost, the reservation still expires into a terminal inconclusive result.

Read and close return exact rows and the window's `state`, `reason`, fault `dispatch`, and `outstanding` slot kinds. `GET` writes `read_at`; close also counts as a read and prevents new captures. Empty expired windows can be reclaimed immediately. Nonempty expired windows, including unread ones, become reclaimable 14 days after expiry. Closed windows whose rows were read can also be reclaimed 14 days after close. A full window table refuses arming with `PeerLookupWindowCapacity`; a full receipt table refuses the write and invalidates the window. Each cap is 256.

`complete` means both slots were sealed, **not** that the test passed: the consumer must join the exact DID and kind to the two reviewed typed refusals and require `issuerNegative`, `dispatch: none`, `wake: none`, and the pinned commit in both rows. `bootstrapMemo: null` means the branch did not consult the memo. `dispatch` measures reaching the candidate mailbox. `wake` measures a wake or alarm call: reading a candidate's real `registeredDocument` can schedule a mailbox alarm even though this route never calls the hosted-agent wake path.
