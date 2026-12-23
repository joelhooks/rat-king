export const DETAIL_MAX_BYTES = 300;

const encoder = new TextEncoder();

export const clipDetail = (
  text: string,
  maxBytes = DETAIL_MAX_BYTES
): string => {
  const line = text.replaceAll(/\s+/gu, " ").trim();

  if (encoder.encode(line).length <= maxBytes) {
    return line;
  }

  let clipped = "";

  for (const character of line) {
    if (encoder.encode(`${clipped}${character}…`).length > maxBytes) {
      break;
    }

    clipped += character;
  }

  return `${clipped}…`;
};
