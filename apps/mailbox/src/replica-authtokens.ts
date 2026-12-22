import * as Hosted from "./hosted-worker.ts";
import { standbyAlarm } from "./replica-alarm.ts";
import { restore } from "./replica-restore.ts";
import { localStatus } from "./replica-status.ts";

export class AuthTokens extends Hosted.AuthTokens {
  override alarm = standbyAlarm(this.ctx);

  get replicaStatus() {
    return localStatus(this.ctx);
  }

  restore(body: string, digest: string) {
    return restore(this.ctx, "AUTH_TOKENS", body, digest);
  }
}
