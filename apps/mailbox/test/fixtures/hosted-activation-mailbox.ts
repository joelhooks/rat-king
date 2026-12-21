import { Mailbox as ProductionMailbox } from "../../src/worker.ts";
import { TestFailure } from "../celld.ts";

export class Mailbox extends ProductionMailbox {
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

  breakSnapshot() {
    this.ctx.storage.sql.exec(
      "UPDATE events SET value=json_set(value, '$.seq', 3) WHERE seq=2"
    );
  }

  backdateAdmission() {
    this.ctx.storage.sql.exec(
      "UPDATE events SET value=json_set(value, '$.receipt.recordedAt', '2019-12-31T23:59:59.999Z') WHERE seq=(SELECT MIN(seq) FROM events WHERE json_type(value,'$.envelope')='object')"
    );
  }
}
