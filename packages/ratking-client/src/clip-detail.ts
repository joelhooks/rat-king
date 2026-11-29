export const DETAIL_MAX_BYTES = 300;

const encoder = new TextEncoder();

export const clipDetail = (text: string): string => {
  const line = text.replaceAll(/\s+/gu, " ").trim();

  if (encoder.encode(line).length <= DETAIL_MAX_BYTES) {
    return line;
  }

  let clipped = "";

  for (const character of line) {
    if (encoder.encode(`${clipped}${character}…`).length > DETAIL_MAX_BYTES) {
      break;
    }

    clipped += character;
  }

  return `${clipped}…`;
};
