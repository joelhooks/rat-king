import { Issuer as BaseIssuer } from "../../src/replica-worker.ts";
import { exercise } from "./replica-classes.ts";

export class Issuer extends BaseIssuer {
  exercise(marker: string) {
    return exercise(this.ctx, "ISSUER", marker);
  }
}
