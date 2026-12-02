import { Schema } from "effect";

import {
  PeerLookupReceipt,
  receiptAckMillis,
  WindowFault,
} from "./peer-lookup-evidence.ts";
import type {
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

const receiptCap = 256;

const WindowRow = Schema.Struct({
  closedAt: Schema.NullOr(Schema.Int),
  expiresAt: Schema.Int,
  fault: Schema.NullOr(WindowFault),
  faultDispatch: Schema.NullOr(Schema.Literals(["none", "attempted"])),
  issuerCommit: Schema.String,
  serviceDid: Schema.String,
});

const ReceiptRow = Schema.Struct({
  acknowledged: Schema.Int,
  receipt: Schema.fromJsonString(PeerLookupReceipt),
});

const Total = Schema.Struct({ total: Schema.Int });

const windowAt = (sql: Sql, correlationId: string) => {
  const [row] = sql.exec(
    "SELECT expires_at AS expiresAt, service_did AS serviceDid, issuer_commit AS issuerCommit, closed_at AS closedAt, fault, fault_dispatch AS faultDispatch FROM peer_lookup_windows WHERE correlation_id=?",
    correlationId
  );

  return row === undefined
    ? undefined
    : Schema.decodeUnknownSync(WindowRow)(row);
};

const current = (sql: Sql, permit: PeerLookupPermit) => {
  const window = windowAt(sql, permit.correlationId);

  return (
    window?.closedAt === null &&
    window.fault === null &&
    window.serviceDid === permit.serviceDid &&
    window.expiresAt === permit.expiresAt &&
    window.issuerCommit === permit.issuerCommit
  );
};

const discardable = `SELECT w.correlation_id FROM peer_lookup_windows AS w
  WHERE w.expires_at<=? AND w.closed_at<=? AND NOT EXISTS (
    SELECT 1 FROM peer_lookup_receipts AS r WHERE r.correlation_id=w.correlation_id
      AND (r.read_at IS NULL OR r.completed_at>?)
  )`;

const prune = (sql: Sql, now: number) => {
  const cutoff = now - retentionMillis;

  sql.exec(
    `DELETE FROM peer_lookup_receipts WHERE correlation_id IN (${discardable})`,
    cutoff,
    cutoff,
    cutoff
  );
  sql.exec(
    `DELETE FROM peer_lookup_windows WHERE correlation_id IN (${discardable})`,
    cutoff,
    cutoff,
    cutoff
  );
};

const windowState = (
  fault: WindowFaultValue | null,
  bothAcknowledged: boolean,
  ended: boolean
): PeerLookupWindow["state"] => {
  switch (fault) {
    case "duplicateSlot":
    case "capacity": {
      return "invalid";
    }

    case "issuerPositive":
    case "writeUnacknowledged": {
      return "inconclusive";
    }

    case null: {
      if (bothAcknowledged) {
        return "complete";
      }

      return ended ? "inconclusive" : "pending";
    }

    default: {
      return fault satisfies never;
    }
  }
};

export const peerLookupTransactions = (sql: Sql) => {
  const invalidate = (
    permit: PeerLookupPermit,
    reason: WindowFaultValue,
    dispatch: LookupTrace["dispatch"]
  ) => {
    if (current(sql, permit)) {
      sql.exec(
        "UPDATE peer_lookup_windows SET fault=?, fault_dispatch=? WHERE correlation_id=?",
        reason,
        dispatch,
        permit.correlationId
      );
    }
  };

  return {
    arm: (arm: PeerLookupArmValue, now: number) => {
      if (
        arm.expiresAt <= now ||
        windowAt(sql, arm.correlationId) !== undefined
      ) {
        return false;
      }

      sql.exec(
        "INSERT INTO peer_lookup_windows (correlation_id, service_did, expires_at, issuer_commit) VALUES (?,?,?,?)",
        arm.correlationId,
        arm.serviceDid,
        arm.expiresAt,
        arm.issuerCommit
      );

      return true;
    },
    confirm: (permit: PeerLookupPermit, completedAt: number, now: number) => {
      if (
        current(sql, permit) &&
        now < permit.expiresAt &&
        now < completedAt + receiptAckMillis
      ) {
        sql.exec(
          "UPDATE peer_lookup_receipts SET acknowledged=1 WHERE correlation_id=? AND kind=? AND completed_at=?",
          permit.correlationId,
          permit.kind,
          completedAt
        );
      }
    },
    invalidate,
    permit: (
      claim: PeerLookupClaimValue,
      issuerCommit: string,
      now: number
    ): PeerLookupPermit | undefined => {
      const window = windowAt(sql, claim.correlationId);

      return window?.closedAt === null &&
        window.fault === null &&
        window.expiresAt > now &&
        window.issuerCommit === issuerCommit &&
        window.serviceDid === claim.serviceDid
        ? { ...claim, expiresAt: window.expiresAt, issuerCommit }
        : undefined;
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

      const entries = Array.from(
        sql.exec(
          "SELECT receipt, acknowledged FROM peer_lookup_receipts WHERE correlation_id=? ORDER BY kind LIMIT 2",
          correlationId
        ),
        (row) => Schema.decodeUnknownSync(ReceiptRow)(row)
      );

      const rows = entries.map(({ receipt }) => receipt);

      const overdue = entries.find(
        ({ receipt, acknowledged }) =>
          acknowledged === 0 && now >= receipt.completedAt + receiptAckMillis
      );

      const fault =
        window.fault ?? (overdue === undefined ? null : "writeUnacknowledged");

      const dispatch =
        window.faultDispatch ?? overdue?.receipt.dispatch ?? null;

      const bothAcknowledged =
        entries.length === 2 &&
        entries.every(({ acknowledged }) => acknowledged === 1);

      const ended =
        close || window.closedAt !== null || now >= window.expiresAt;

      const state = windowState(fault, bothAcknowledged, ended);

      sql.exec(
        "UPDATE peer_lookup_receipts SET read_at=? WHERE correlation_id=? AND read_at IS NULL",
        now,
        correlationId
      );

      if (close && window.closedAt === null) {
        sql.exec(
          "UPDATE peer_lookup_windows SET closed_at=?, fault=NULLIF(?,''), fault_dispatch=NULLIF(?,'') WHERE correlation_id=?",
          now,
          fault ?? "",
          dispatch ?? "",
          correlationId
        );
      }

      return { correlationId, dispatch, reason: fault, rows, state };
    },
    stage: (permit: PeerLookupPermit, row: ReceiptDraft, now: number) => {
      prune(sql, now);

      if (!current(sql, permit) || now >= permit.expiresAt) {
        return false;
      }

      const [existing] = sql.exec(
        "SELECT 1 FROM peer_lookup_receipts WHERE correlation_id=? AND kind=?",
        permit.correlationId,
        permit.kind
      );

      if (existing !== undefined) {
        invalidate(permit, "duplicateSlot", row.dispatch);

        return false;
      }

      if (now >= row.completedAt + receiptAckMillis) {
        invalidate(permit, "writeUnacknowledged", row.dispatch);

        return false;
      }

      const [count] = sql.exec(
        "SELECT COUNT(*) AS total FROM peer_lookup_receipts"
      );

      if (Schema.decodeUnknownSync(Total)(count).total >= receiptCap) {
        invalidate(permit, "capacity", row.dispatch);

        return false;
      }

      const receipt: PeerLookupReceiptValue = {
        ...row,
        issuerCommit: permit.issuerCommit,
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
  };
};
