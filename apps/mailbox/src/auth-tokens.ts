import { DurableObject } from "cloudflare:workers";
import { Clock, Effect } from "effect";

import type { Bindings } from "./bindings.ts";

const PLACES_PER_SECOND = 2 ** 20;

export type TokenRecord = "expired" | "recorded" | "reused";

export class AuthTokens extends DurableObject<Bindings> {
  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS tokens (issuer TEXT NOT NULL, jti TEXT NOT NULL, exp INTEGER NOT NULL, PRIMARY KEY(issuer,jti))"
    );
    ctx.storage.sql.exec(
      "CREATE INDEX IF NOT EXISTS tokens_exp ON tokens(exp)"
    );
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS tokens_by_expiry (place INTEGER PRIMARY KEY, issuer TEXT NOT NULL, jti TEXT NOT NULL)"
    );
  }

  consume(issuer: string, jti: string, exp: number, now: number) {
    const record = this.whileValid(exp, now, (sql, second) => {
      sql.exec("DELETE FROM tokens WHERE exp <= ?", second);

      const existing = sql
        .exec("SELECT jti FROM tokens WHERE issuer=? AND jti=?", issuer, jti)
        .toArray();

      if (existing.length) {
        return "reused";
      }

      sql.exec(
        "INSERT INTO tokens (issuer,jti,exp) VALUES (?,?,?)",
        issuer,
        jti,
        exp
      );

      return "recorded";
    });

    return record === "recorded";
  }

  consumeByExpiry(issuer: string, jti: string, exp: number, now: number) {
    return this.whileValid(exp, now, (sql, second) => {
      sql.exec(
        "DELETE FROM tokens_by_expiry WHERE place < ?",
        (second + 1) * PLACES_PER_SECOND
      );

      const first = exp * PLACES_PER_SECOND;
      const end = first + PLACES_PER_SECOND;

      const existing = sql
        .exec(
          "SELECT place FROM tokens_by_expiry WHERE place >= ? AND place < ? AND issuer=? AND jti=?",
          first,
          end,
          issuer,
          jti
        )
        .toArray();

      if (existing.length) {
        return "reused";
      }

      sql.exec(
        "INSERT INTO tokens_by_expiry (place,issuer,jti) SELECT COALESCE(MAX(place)+1,?),?,? FROM tokens_by_expiry WHERE place >= ? AND place < ?",
        first,
        issuer,
        jti,
        first,
        end
      );

      return "recorded";
    });
  }

  private whileValid(
    exp: number,
    now: number,
    record: (sql: SqlStorage, second: number) => TokenRecord
  ): TokenRecord {
    const own = Effect.runSync(Clock.currentTimeMillis);

    if (exp <= Math.floor(Math.max(own, now) / 1000)) {
      return "expired";
    }

    return this.ctx.storage.transactionSync(() =>
      record(this.ctx.storage.sql, Math.floor(own / 1000))
    );
  }
}
