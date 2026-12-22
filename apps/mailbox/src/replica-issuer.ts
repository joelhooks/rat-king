import * as Hosted from "./hosted-worker.ts";
import { standbyAlarm } from "./replica-alarm.ts";
import { restore } from "./replica-restore.ts";
import { localStatus } from "./replica-status.ts";

export class Issuer extends Hosted.Issuer {
  override alarm = standbyAlarm(this.ctx);

  get replicaStatus() {
    return localStatus(this.ctx);
  }

  restore(body: string, digest: string, parts: readonly string[] = []) {
    return restore(this.ctx, "ISSUER", body, digest, parts);
  }
}
