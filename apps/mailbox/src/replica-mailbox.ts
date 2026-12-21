import { Mailbox as ColdMailbox } from "./cold-mailbox.ts";
import { standbyAlarm } from "./replica-alarm.ts";
import { restore } from "./replica-restore.ts";

export class Mailbox extends ColdMailbox {
  override alarm = standbyAlarm(this.ctx);

  restore(body: string, digest: string) {
    return restore(this.ctx, "MAILBOX", body, digest);
  }
}
