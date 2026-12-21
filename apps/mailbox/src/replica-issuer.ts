import * as Hosted from "./hosted-worker.ts";
import { standbyAlarm } from "./replica-alarm.ts";
import { restore } from "./replica-restore.ts";

export class Issuer extends Hosted.Issuer {
  override alarm = standbyAlarm(this.ctx);

  restore(body: string, digest: string) {
    return restore(this.ctx, "ISSUER", body, digest);
  }
}
