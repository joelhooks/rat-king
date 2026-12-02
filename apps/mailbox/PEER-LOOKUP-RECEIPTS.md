# Peer lookup evidence

These operator routes use the existing mailbox service-auth audience (`${SERVICE_DID}#mailbox`), with `lxm` equal to the literal route name. They require `OPERATOR_DIDS` and the shared `did:web` service authentication. Other allowlisted DID methods fail with `UnsupportedOperatorDid`. They do not read candidate mailboxes, including to authenticate the operator. Normal peer lookup responses never include evidence.

| Method | Path | Input |
| --- | --- | --- |
| POST | `/xrpc/admin.armPeerLookupReceipts` | Signed arm grant |
| GET | `/xrpc/admin.getPeerLookupReceipts` | Exactly one `correlationId` query parameter |
| POST | `/xrpc/admin.closePeerLookupReceipts` | JSON with `correlationId` |
| POST | `/xrpc/admin.discardPeerLookupReceipts` | JSON with `correlationId` and optional boolean `force` |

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

The signature is unpadded base64url of the 64-byte low-S ES256 signature (`r || s`). The authenticated caller must be the grant's operator. The Issuer must be on the grant's commit. The signed `serviceDid` is the one allowed evidence caller for this arm. The operator chooses it; the Worker does not compare it to a configured Mischief DID. Arm prunes eligible windows before checking for a conflict. A retained correlation returns `409 Conflict`. Use a fresh correlation for every proof; never reuse a discarded or pruned ID. A Worker without a background context refuses to arm with `EvidenceContextMissing`. Hand the successful response, not a locally prepared grant, to the bound service through operator tooling.

The bound service sends `x-ratking-lookup-correlation` and `x-ratking-lookup-kind` (`freshProbe` or `fixedFixture`) with its authenticated `getPeerDocument` request. Existing service auth and replay run first. An authenticated tag adds one Issuer primary-key read to match the active arm, caller and full commit. The check has a 500 ms deadline. A missing match runs the ordinary path without a receipt or observation RPC. A failed or timed-out check runs the ordinary path and attempts a background `armCheckFailed` fault on the matching window. A failed reservation similarly attempts `reserveFailed`. If the fault write itself fails, the backstop is Side A sending each tagged kind only once, never retrying it. A matching arm with duplicate `did` parameters is refused as `DuplicatePeerLookupDid`; otherwise the candidate binding and lookup share the same decoded DID. After the response is formed, `waitUntil` rechecks the arm and reserves the slot durably. No receipt write delays the response. The Issuer uses its own clock for the ten-second deadline from reservation; `completedAt` is evidence metadata, not a deadline. The Worker stages and confirms the receipt, then seals it only after it observes a successful confirm. An outstanding slot cannot be replaced. If acknowledgement or invalidation is lost, the reservation still expires into a terminal inconclusive result.

Read and close return exact rows with `confirmed: true` only for sealed rows, plus the window's `state`, `reason`, fault `dispatch`, `outstanding` slot kinds, and `ignoredAfterComplete` count. An undecodable window or row returns `500 PeerLookupCorrupt`. `GET` writes `read_at`; close also counts as a read and prevents new captures. Empty expired windows without a fault can be reclaimed immediately. Faulted or nonempty windows remain readable until 14 days after expiry, including unread ones. Closed windows without a fault whose rows were read can also be reclaimed 14 days after close. A full window table refuses arming with `PeerLookupWindowCapacity`. Fewer than two free receipt rows refuses arming with `PeerLookupReceiptCapacity`. Arming does not allocate those rows; if other writers fill the table first, staging refuses the write and invalidates the window. Each cap is 256. Discard frees capacity immediately. It requires a prior read and no unread rows, or explicit `force: true`; unread discard otherwise returns `409 PeerLookupUnread`. A `404 NotFound` read of an armed ID is a failed proof, whether the window was pruned, discarded or never installed.

`complete` means both slots were sealed, **not** that the test passed: the consumer must join the exact DID and kind to the two reviewed typed refusals and require `issuerNegative`, `dispatch: none`, `wake: none`, and the pinned commit in both rows. `bootstrapMemo: null` means the branch did not consult the memo. `dispatch` records attempted access to the candidate mailbox by name or ID, including host-case variants. Access to the signer's own, distinct mailbox during authentication does not count. `wake` records access to the candidate's AGENT binding or a call to `setAlarm` by `armTraffic` in the observed mailbox document read; merely reusing a pending alarm does not count. A Mailbox `get` that cannot be attributed to a name or matched to the candidate ID makes the evidence inconclusive. If an observation RPC fails, the Worker uses the ordinary RPC for the response and invalidates the window as `unobservedBranch`. Both signals must be `none` for the negative proof. The scope covers awaited work and document reads through another Mailbox. Detached work after the scope ends is not counted. The pre-match auth path keeps its ordinary RPCs. Its candidate Mailbox access is sampled passively at the binding; `backfillDirectoryDocument` itself calls `backfillDocumentJson`, which uses only the Issuer store. A duplicate slot before completion invalidates the window. Completion freezes the rows and fault state; subsequent lookups while the arm is live increment `ignoredAfterComplete`. Closing stops further captures and counting. Side A sends each kind once.

The five receipt labels come from pinned `ops/flagon-proof/ab-contract.md:15` (infra `e7d877c`, SHA-256 `0c452254785b21a6fdc432d4322553bb00631beef73c5dd55763c8aeba48593d`). `configured` and `cachedDocument` decide before registration, `bootstrapBypass` after a true bootstrap result, `issuerNegative` after the guard's `NotRegistered` refusal, and `unavailable` on other registration failures. A positive registration invalidates the window instead of minting a sixth receipt label. Line 25 requires exact joins and both explicit `none` fields.

In the main ship path, `stacks/nest/ship-command.ts:715–720` decodes `git rev-parse origin/main` with `Sha`, the 40-character lowercase-hex schema in `stacks/nest/ship-config.ts:7`. `stacks/nest/ship-attempt.ts:55` sets `RAT_KING_COMMIT`; `stacks/nest/deploy-payloads.ts:66` reads it and `packages/alchemy-nest/src/deployment-config.ts:106` supplies it to the Worker as `__BUNDLE_COMMIT__`.
