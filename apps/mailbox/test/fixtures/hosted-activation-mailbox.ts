/* oxlint-disable typescript/promise-function-async -- Keep direct workerd RPC promise boundaries. */
import { Effect } from "effect";

import { Mailbox as ProductionMailbox } from "../../src/hosted-worker.ts";
import { TestFailure } from "../celld.ts";

export class Mailbox extends ProductionMailbox {
  private lookupFault: "fail" | "settle" | "timeout" | undefined;

  nextLookup(fault: "fail" | "settle" | "timeout") {
    this.lookupFault = fault;
  }

  override deliveredTargets(
    messages: Parameters<ProductionMailbox["deliveredTargets"]>[0]
  ) {
    const fault = this.lookupFault;
    this.lookupFault = undefined;

    if (fault === "fail") {
      throw new TestFailure({ message: "Fixture mailbox unavailable" });
    }

    if (fault === "timeout") {
      return Effect.runPromise(Effect.sleep("7 seconds").pipe(Effect.as([])));
    }

    const [message] = messages;

    if (fault === "settle" && message && messages.length === 1) {
      return this.settle(
        message.senderDid,
        message.messageId,
        "fail",
        "Fixture settled"
      ).then(() => super.deliveredTargets(messages));
    }

    return super.deliveredTargets(messages);
  }

  override recordWake(
    sender: string,
    tid: string,
    outcome: "accepted" | "unavailable"
  ) {
    if (this.ctx.id.name === "did:web:one.example.invalid") {
      const { sql } = this.ctx.storage;
      sql.exec("CREATE TABLE IF NOT EXISTS attempts (tid TEXT)");
      sql.exec("INSERT INTO attempts VALUES (?)", tid);

      if ([...sql.exec("SELECT tid FROM attempts")].length === 1) {
        throw new TestFailure({ message: "Wake evidence storage unavailable" });
      }
    }

    super.recordWake(sender, tid, outcome);
  }

  redeliveries() {
    return [
      ...this.ctx.storage.sql.exec(
        "SELECT seq FROM events WHERE json_type(value,'$.envelope')='object' AND json_extract(value,'$.receipt.seq') < seq"
      ),
    ].length;
  }

  receipt(tid: string) {
    const [row] = this.ctx.storage.sql.exec(
      "SELECT json_extract(value,'$.current.state') AS state,json_extract(value,'$.current.detail') AS detail,json_extract(value,'$.current.recordedAt') AS at FROM messages WHERE tid=?",
      tid
    );

    return { at: row?.at, detail: row?.detail, state: row?.state };
  }

  private loseSkip = false;

  failSkip() {
    this.loseSkip = true;
  }

  override recordSkips(...args: Parameters<ProductionMailbox["recordSkips"]>) {
    if (this.loseSkip) {
      this.loseSkip = false;
      throw new TestFailure({ message: "Skip report lost" });
    }

    return super.recordSkips(...args);
  }

  corruptAge(corrupt: boolean) {
    this.ctx.storage.sql.exec(
      "UPDATE hosted_age SET firing=? WHERE singleton=1",
      corrupt ? "unknown" : 0
    );
  }

  forgetAlarm() {
    return this.ctx.storage.deleteAlarm();
  }

  ageRow(
    sender: string,
    tid: string,
    state: "accepted" | "delivered" | "queued",
    at?: string,
    deliveredAt = at
  ) {
    const stamp = { recordedAt: at, state };
    this.ctx.storage.sql.exec(
      "INSERT INTO messages(sender,tid,value) VALUES(?,?,?)",
      sender,
      tid,
      JSON.stringify({
        admission: stamp,
        current: { recordedAt: deliveredAt, state },
      })
    );
  }

  ageAlarm() {
    return this.ctx.storage.getAlarm();
  }

  backdateOutstanding(state: "accepted" | "delivered", at: string) {
    this.ctx.storage.sql.exec(
      "UPDATE events SET value=json_set(value,'$.receipt.recordedAt',?) WHERE json_extract(value,'$.receipt.seq') IN (SELECT json_extract(value,'$.current.seq') FROM messages WHERE json_extract(value,'$.current.state')=? AND json_extract(value,'$.admission.recordedAt')>='2020-01-01')",
      at,
      state
    );
    this.ctx.storage.sql.exec(
      "UPDATE messages SET value=json_set(value, CASE WHEN ?='accepted' THEN '$.admission.recordedAt' ELSE '$.current.recordedAt' END, ?) WHERE json_extract(value,'$.current.state')=? AND json_extract(value,'$.admission.recordedAt')>='2020-01-01'",
      state,
      at,
      state
    );
  }

  tickMailbox() {
    return super.alarm();
  }

  countMail() {
    return [...this.ctx.storage.sql.exec("SELECT tid FROM messages")].length;
  }
  repairSnapshot() {
    this.ctx.storage.sql.exec(
      "UPDATE events SET value=json_set(value,'$.seq',seq) WHERE json_extract(value,'$.seq')<>seq"
    );
  }

  breakSnapshot() {
    this.ctx.storage.sql.exec(
      "UPDATE events SET value=json_set(value, '$.seq', 0) WHERE seq=(SELECT MAX(seq) FROM events)"
    );
  }

  backdateAdmission() {
    this.ctx.storage.sql.exec(
      "UPDATE messages SET value=json_remove(value,'$.admission.recordedAt','$.current.recordedAt') WHERE json_extract(value,'$.admission.seq')=(SELECT seq FROM events WHERE json_type(value,'$.envelope')='object' ORDER BY seq LIMIT 1 OFFSET 1)"
    );
    this.ctx.storage.sql.exec(
      "UPDATE events SET value=json_remove(value,'$.receipt.recordedAt') WHERE seq=(SELECT seq FROM events WHERE json_type(value,'$.envelope')='object' ORDER BY seq LIMIT 1 OFFSET 1)"
    );
    this.ctx.storage.sql.exec(
      "UPDATE messages SET value=json_set(value,'$.admission.recordedAt','2019-12-31T23:59:59.999Z') WHERE json_extract(value,'$.admission.seq')=(SELECT MIN(seq) FROM events WHERE json_type(value,'$.envelope')='object')"
    );
    this.ctx.storage.sql.exec(
      "UPDATE events SET value=json_set(value, '$.receipt.recordedAt', '2019-12-31T23:59:59.999Z') WHERE seq=(SELECT MIN(seq) FROM events WHERE json_type(value,'$.envelope')='object')"
    );
  }
}
