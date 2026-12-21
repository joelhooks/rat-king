import { Option, Redacted } from "effect";
import { timingSafeEqual } from "effect/crypto/Mac";

const encoder = new TextEncoder();

export const isValidWorkBearer = (
  configuredToken: Option.Option<Redacted.Redacted>,
  authorization: string | undefined
): boolean => {
  if (Option.isNone(configuredToken) || authorization === undefined) {
    return false;
  }

  const expected = Redacted.value(configuredToken.value);

  if (expected.length === 0) {
    return false;
  }

  return timingSafeEqual(
    encoder.encode(authorization),
    encoder.encode(`Bearer ${expected}`)
  );
};
