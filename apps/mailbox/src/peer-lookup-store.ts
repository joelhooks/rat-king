import { Schema } from "effect";

import {
  maxArmMillis,
  PeerLookupReceipt,
  receiptAckMillis,
  WindowFault,
} from "./peer-lookup-evidence.ts";
import type {
  LookupCaptureFault,
  LookupTrace,
  PeerLookupArmValue,
  PeerLookupClaimValue,
  PeerLookupPermit,
  PeerLookupReceiptValue,
  PeerLookupWindow,
  ReceiptDraft,
  WindowFaultValue,
} from "./peer-lookup-evidence.ts";
import type { Sql } from "./sqlite.ts";

const retentionMillis = 14 * 24 * 60 * 60 * 1000;

const tableCap = 256;

const WindowRow = Schema.Struct({
  closedAt: Schema.NullOr(Schema.Int),
  expiresAt: Schema.Int,
  fault: Schema.NullOr(WindowFault),
  faultDispatch: Schema.NullOr(Schema.Literals(["none", "attempted"])),
  ignoredAfterComplete: Schema.Int,
  issuerCommit: Schema.String,
  serviceDid: Schema.String,
});

type StoredWindow = typeof WindowRow.Type;

const Reservation = Schema.Struct({ reservationId: Schema.Int });

const SlotStatus = Schema.Struct({
  kind: PeerLookupReceipt.fields.kind,
  reservedAt: Schema.Int,
  sealed: Schema.Int,
});

const ReceiptRow = Schema.Struct({
  acknowledged: Schema.Int,
  receipt: Schema.fromJsonString(PeerLookupReceipt),
});

const Total = Schema.Struct({ total: Schema.Int });

const windowAt = (sql: Sql, correlationId: string) => {
  const [row] = sql.exec(
    "SELECT expires_at AS expiresAt, service_did AS serviceDid, issuer_commit AS issuerCommit, closed_at AS closedAt, fault, fault_dispatch AS faultDispatch, ignored_after_complete AS ignoredAfterComplete FROM peer_lookup_windows WHERE correlation_id=?",
    correlationId
  );

  return row === undefined
    ? undefined
    : Schema.decodeUnknownSync(WindowRow)(row);
};

const slotAt = (sql: Sql, claim: PeerLookupClaimValue) => {
  const [row] = sql.exec(
    "SELECT reservation_id AS reservationId FROM peer_lookup_slots WHERE correlation_id=? AND kind=?",
    claim.correlationId,
    claim.kind
  );

  return row === undefined
    ? undefined
    : Schema.decodeUnknownSync(Reservation)(row);
};

const matchingArm = (
  window: StoredWindow | undefined,
  permit: PeerLookupPermit
) =>
  window?.issuerCommit === permit.issuerCommit &&
  window.serviceDid === permit.serviceDid &&
  window.expiresAt === permit.expiresAt;

const current = (sql: Sql, permit: PeerLookupPermit, now: number) => {
  const window = windowAt(sql, permit.correlationId);

  return (
    window?.closedAt === null &&
    window.fault === null &&
    now < window.expiresAt &&
    matchingArm(window, permit) &&
    slotAt(sql, permit)?.reservationId === permit.reservationId
  );
};

const doneSlots =
  "(SELECT COUNT(*) FROM peer_lookup_slots WHERE correlation_id=peer_lookup_windows.correlation_id AND sealed=1)";

const countIgnored = (sql: Sql, correlationId: string) => {
  const [updated] = sql.exec(
    `UPDATE peer_lookup_windows SET ignored_after_complete=ignored_after_complete+1 WHERE correlation_id=? AND fault IS NULL AND ${doneSlots}=2 RETURNING ignored_after_complete`,
    correlationId
  );

  return updated !== undefined;
};

const setFault = (
  sql: Sql,
  correlationId: string,
  reason: WindowFaultValue,
  dispatch: LookupTrace["dispatch"] | null
) => {
  sql.exec(
    `UPDATE peer_lookup_windows SET fault=?, fault_dispatch=NULLIF(?,'') WHERE correlation_id=? AND fault IS NULL AND ${doneSlots}<2`,
    reason,
    dispatch ?? "",
    correlationId
  );
};

const discardable = `SELECT w.correlation_id FROM peer_lookup_windows AS w WHERE
  (w.expires_at<=? AND w.fault IS NULL
    AND NOT EXISTS (SELECT 1 FROM peer_lookup_receipts r WHERE r.correlation_id=w.correlation_id)
    AND NOT EXISTS (SELECT 1 FROM peer_lookup_slots s WHERE s.correlation_id=w.correlation_id))
  OR w.expires_at<=?
  OR (w.closed_at<=? AND w.fault IS NULL
    AND NOT EXISTS (SELECT 1 FROM peer_lookup_receipts r WHERE r.correlation_id=w.correlation_id AND r.read_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM peer_lookup_slots s WHERE s.correlation_id=w.correlation_id AND s.sealed=0))`;

const prune = (sql: Sql, now: number) => {
  const cutoff = now - retentionMillis;

  sql.exec(
    `DELETE FROM peer_lookup_slots WHERE correlation_id IN (${discardable})`,
    now,
    cutoff,
    cutoff
  );
  sql.exec(
    `DELETE FROM peer_lookup_receipts WHERE correlation_id IN (${discardable})`,
    now,
    cutoff,
    cutoff
  );
  sql.exec(
    `DELETE FROM peer_lookup_windows WHERE correlation_id IN (${discardable})`,
    now,
    cutoff,
    cutoff
  );
};

const windowState = (
  fault: WindowFaultValue | null,
  bothSealed: boolean,
  ended: boolean
): PeerLookupWindow["state"] => {
  switch (fault) {
    case "duplicateSlot":
    case "capacity": {
      return "invalid";
    }

    case "issuerPositive":
    case "writeUnacknowledged":
    case "unobservedBranch":
    case "commitMismatch":
    case "armCheckFailed":
    case "reserveFailed": {
      return "inconclusive";
    }

    case null: {
      if (bothSealed) {
        return "complete";
      }

      return ended ? "inconclusive" : "pending";
    }

    default: {
      return fault satisfies never;
    }
  }
};

const overdueSlot = (sql: Sql, correlationId: string, now: number) => {
  const [row] = sql.exec(
    "SELECT 1 FROM peer_lookup_slots WHERE correlation_id=? AND sealed=0 AND reserved_at<=? LIMIT 1",
    correlationId,
    now - receiptAckMillis
  );

  return row !== undefined;
};

export const activePeerLookup = (
  sql: Sql,
  claim: PeerLookupClaimValue,
  commit: string,
  now: number
) => {
  const window = windowAt(sql, claim.correlationId);

  return (
    window?.closedAt === null &&
    window.fault === null &&
    window.expiresAt > now &&
    window.serviceDid === claim.serviceDid &&
    window.issuerCommit === commit
  );
};

export const reservePeerLookup = (
  sql: Sql,
  claim: PeerLookupClaimValue,
  workerCommit: string,
  issuerCommit: string,
  now: number
): PeerLookupPermit | null => {
  const window = windowAt(sql, claim.correlationId);

  if (
    window?.closedAt !== null ||
    window.fault !== null ||
    window.expiresAt <= now ||
    window.serviceDid !== claim.serviceDid
  ) {
    return null;
  }

  return sql.transaction(() => {
    if (countIgnored(sql, claim.correlationId)) {
      return null;
    }

    if (issuerCommit !== workerCommit || issuerCommit !== window.issuerCommit) {
      setFault(sql, claim.correlationId, "commitMismatch", null);

      return null;
    }

    if (overdueSlot(sql, claim.correlationId, now)) {
      setFault(sql, claim.correlationId, "writeUnacknowledged", null);

      return null;
    }

    if (slotAt(sql, claim) !== undefined) {
      setFault(sql, claim.correlationId, "duplicateSlot", null);

      return null;
    }

    const [reserved] = sql.exec(
      "INSERT INTO peer_lookup_slots (correlation_id, kind, reserved_at) VALUES (?,?,?) RETURNING reservation_id AS reservationId",
      claim.correlationId,
      claim.kind,
      now
    );

    return {
      ...claim,
      expiresAt: window.expiresAt,
      issuerCommit,
      reservationId:
        Schema.decodeUnknownSync(Reservation)(reserved).reservationId,
      reservedAt: now,
    };
  });
};

const freshSlot = (sql: Sql, permit: PeerLookupPermit, now: number) => {
  if (!current(sql, permit, now)) {
    return false;
  }

  if (overdueSlot(sql, permit.correlationId, now)) {
    setFault(sql, permit.correlationId, "writeUnacknowledged", null);

    return false;
  }

  return true;
};

export const peerLookupTransactions = (sql: Sql) => ({
  arm: (arm: PeerLookupArmValue, now: number) => {
    if (arm.expiresAt <= now || arm.expiresAt - now > maxArmMillis) {
      return "expiry";
    }

    prune(sql, now);

    if (windowAt(sql, arm.correlationId) !== undefined) {
      return "conflict";
    }

    const [count] = sql.exec(
      "SELECT COUNT(*) AS total FROM peer_lookup_windows"
    );

    if (Schema.decodeUnknownSync(Total)(count).total >= tableCap) {
      return "capacity";
    }

    const [receipts] = sql.exec(
      "SELECT COUNT(*) AS total FROM peer_lookup_receipts"
    );

    if (Schema.decodeUnknownSync(Total)(receipts).total > tableCap - 2) {
      return "receiptCapacity";
    }

    sql.exec(
      "INSERT INTO peer_lookup_windows (correlation_id, service_did, expires_at, issuer_commit) VALUES (?,?,?,?)",
      arm.correlationId,
      arm.serviceDid,
      arm.expiresAt,
      arm.issuerCommit
    );

    return "installed";
  },
  confirm: (permit: PeerLookupPermit, now: number) => {
    if (!freshSlot(sql, permit, now)) {
      return false;
    }

    const [row] = sql.exec(
      "UPDATE peer_lookup_receipts SET acknowledged=1 WHERE correlation_id=? AND kind=? AND acknowledged=0 RETURNING acknowledged",
      permit.correlationId,
      permit.kind
    );

    return row !== undefined;
  },
  discard: (correlationId: string, force: boolean) => {
    const [window] = sql.exec(
      "SELECT read_at FROM peer_lookup_windows WHERE correlation_id=?",
      correlationId
    );

    if (window === undefined) {
      return "missing";
    }

    if (!force) {
      const { read_at: readAt } = Schema.decodeUnknownSync(
        Schema.Struct({ read_at: Schema.NullOr(Schema.Int) })
      )(window);

      const [unread] = sql.exec(
        "SELECT 1 FROM peer_lookup_receipts WHERE correlation_id=? AND read_at IS NULL LIMIT 1",
        correlationId
      );

      if (readAt === null || unread !== undefined) {
        return "unread";
      }
    }

    sql.exec(
      "DELETE FROM peer_lookup_receipts WHERE correlation_id=?",
      correlationId
    );
    sql.exec(
      "DELETE FROM peer_lookup_slots WHERE correlation_id=?",
      correlationId
    );
    sql.exec(
      "DELETE FROM peer_lookup_windows WHERE correlation_id=?",
      correlationId
    );

    return "discarded";
  },
  faultCapture: (
    claim: PeerLookupClaimValue,
    workerCommit: string,
    issuerCommit: string,
    reason: LookupCaptureFault,
    now: number
  ) => {
    if (
      workerCommit === issuerCommit &&
      activePeerLookup(sql, claim, issuerCommit, now)
    ) {
      setFault(sql, claim.correlationId, reason, null);
    }
  },
  invalidate: (
    permit: PeerLookupPermit,
    reason: WindowFaultValue,
    dispatch: LookupTrace["dispatch"] | null
  ) => {
    if (
      matchingArm(windowAt(sql, permit.correlationId), permit) &&
      slotAt(sql, permit)?.reservationId === permit.reservationId
    ) {
      setFault(sql, permit.correlationId, reason, dispatch);
    }
  },
  read: (
    correlationId: string,
    close: boolean,
    now: number
  ): PeerLookupWindow | null => {
    const window = windowAt(sql, correlationId);

    if (window === undefined) {
      return null;
    }

    const rows = Array.from(
      sql.exec(
        "SELECT receipt, acknowledged FROM peer_lookup_receipts WHERE correlation_id=? ORDER BY kind LIMIT 2",
        correlationId
      ),
      (row) => Schema.decodeUnknownSync(ReceiptRow)(row)
    );

    const slots = Array.from(
      sql.exec(
        "SELECT kind, reserved_at AS reservedAt, sealed FROM peer_lookup_slots WHERE correlation_id=? ORDER BY kind",
        correlationId
      ),
      (slot) => Schema.decodeUnknownSync(SlotStatus)(slot)
    );

    const outstanding = slots.filter(({ sealed }) => sealed === 0);

    const bothSealed =
      rows.length === 2 && slots.length === 2 && outstanding.length === 0;

    const overdue = outstanding.some(
      ({ reservedAt }) => now - reservedAt >= receiptAckMillis
    );

    const fault = window.fault ?? (overdue ? "writeUnacknowledged" : null);
    const ended = close || window.closedAt !== null || now >= window.expiresAt;

    if (overdue) {
      setFault(sql, correlationId, "writeUnacknowledged", null);
    }

    sql.exec(
      "UPDATE peer_lookup_windows SET read_at=? WHERE correlation_id=? AND read_at IS NULL",
      now,
      correlationId
    );
    sql.exec(
      "UPDATE peer_lookup_receipts SET read_at=? WHERE correlation_id=? AND read_at IS NULL",
      now,
      correlationId
    );

    if (close && window.closedAt === null) {
      sql.exec(
        "UPDATE peer_lookup_windows SET closed_at=? WHERE correlation_id=?",
        now,
        correlationId
      );
    }

    return {
      correlationId,
      dispatch: window.faultDispatch,
      ignoredAfterComplete: window.ignoredAfterComplete,
      outstanding: outstanding.map(({ kind }) => kind),
      reason: fault,
      rows: rows.map(({ receipt, acknowledged }) => ({
        ...receipt,
        confirmed:
          acknowledged === 1 &&
          slots.some(
            ({ kind, sealed }) => receipt.kind === kind && sealed === 1
          ),
      })),
      state: windowState(fault, bothSealed, ended),
    };
  },
  seal: (permit: PeerLookupPermit, now: number) => {
    if (freshSlot(sql, permit, now)) {
      sql.exec(
        "UPDATE peer_lookup_slots SET sealed=1 WHERE correlation_id=? AND kind=? AND EXISTS (SELECT 1 FROM peer_lookup_receipts WHERE correlation_id=? AND kind=? AND acknowledged=1)",
        permit.correlationId,
        permit.kind,
        permit.correlationId,
        permit.kind
      );
    }
  },
  stage: (permit: PeerLookupPermit, row: ReceiptDraft, now: number) => {
    if (!freshSlot(sql, permit, now)) {
      return false;
    }

    prune(sql, now);

    const [existing] = sql.exec(
      "SELECT 1 FROM peer_lookup_receipts WHERE correlation_id=? AND kind=?",
      permit.correlationId,
      permit.kind
    );

    if (existing !== undefined) {
      setFault(sql, permit.correlationId, "duplicateSlot", row.dispatch);

      return false;
    }

    const [count] = sql.exec(
      "SELECT COUNT(*) AS total FROM peer_lookup_receipts"
    );

    if (Schema.decodeUnknownSync(Total)(count).total >= tableCap) {
      setFault(sql, permit.correlationId, "capacity", row.dispatch);

      return false;
    }

    const receipt: PeerLookupReceiptValue = {
      ...row,
      correlationId: permit.correlationId,
      issuerCommit: permit.issuerCommit,
      kind: permit.kind,
    };

    sql.exec(
      "INSERT INTO peer_lookup_receipts (correlation_id, kind, completed_at, receipt) VALUES (?,?,?,?)",
      permit.correlationId,
      permit.kind,
      row.completedAt,
      JSON.stringify(receipt)
    );

    return true;
  },
});
