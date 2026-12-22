import { Issuer as BaseIssuer } from "../../src/replica-worker.ts";
import { omitted } from "../../src/replica.ts";
import { exercise, verifyAlarm } from "./replica-classes.ts";

export class Issuer extends BaseIssuer {
  constructor(...args: ConstructorParameters<typeof BaseIssuer>) {
    super(...args);
    verifyAlarm(this.ctx, this.alarm);
  }

  exercise(marker: string) {
    const { sql } = this.ctx.storage;
    sql.exec("INSERT INTO scan_reads VALUES('caller',1,1)");
    sql.exec(
      "INSERT INTO peer_lookup_windows(correlation_id,service_did,expires_at,issuer_commit) VALUES('id','service',1,'commit')"
    );
    sql.exec(
      "INSERT INTO peer_lookup_receipts(correlation_id,kind,completed_at,receipt) VALUES('id','kind',1,'{}')"
    );
    sql.exec(
      "INSERT INTO peer_lookup_slots(correlation_id,kind,reserved_at) VALUES('id','kind',1)"
    );

    return (
      exercise(this.ctx, "ISSUER", marker) &&
      omitted.ISSUER.every(
        (table) => sql.exec(`SELECT 1 FROM ${table}`).toArray().length === 0
      )
    );
  }
}
