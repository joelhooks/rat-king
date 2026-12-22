import { AuthTokens as BaseAuthTokens } from "../../src/replica-worker.ts";
import { verifyAlarm } from "./replica-classes.ts";

export class AuthTokens extends BaseAuthTokens {
  constructor(...args: ConstructorParameters<typeof BaseAuthTokens>) {
    super(...args);
    verifyAlarm(this.ctx, this.alarm);
  }

  rows() {
    return Array.from(
      this.ctx.storage.sql.exec(
        "SELECT rowid AS place,issuer,jti,exp FROM tokens ORDER BY rowid"
      ),
      ({ exp, issuer, jti, place }) => [place, issuer, jti, exp]
    );
  }
}
