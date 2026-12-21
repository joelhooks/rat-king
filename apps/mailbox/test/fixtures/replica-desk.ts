import { Desk as BaseDesk } from "../../src/replica-worker.ts";
import { exercise } from "./replica-classes.ts";

export class Desk extends BaseDesk {
  exercise(marker: string) {
    return exercise(this.ctx, "DESK", marker);
  }
}
