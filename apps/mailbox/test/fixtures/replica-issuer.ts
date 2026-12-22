import { Issuer as BaseIssuer } from "../../src/replica-worker.ts";
import { exercise, verifyAlarm } from "./replica-classes.ts";

export class Issuer extends BaseIssuer {
  constructor(...args: ConstructorParameters<typeof BaseIssuer>) {
    super(...args);
    verifyAlarm(this.ctx, this.alarm);
  }

  exercise(marker: string) {
    return exercise(this.ctx, "ISSUER", marker);
  }
}
