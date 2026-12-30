export const MARK = "> ";

const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/u;

const HIDDEN = /\p{Bidi_Control}|(?!\t)\p{Cc}/gu;

const markedText = (text: string) => {
  const lines = text
    .split(LINE_BREAK)
    .map((line) => line.replaceAll(HIDDEN, ""));

  const end = lines.findLastIndex((line) => line.trim() !== "");

  return lines
    .slice(0, end + 1)
    .map((line) => `${MARK}${line}`)
    .join("\n");
};

export const letterText = (verified: boolean | undefined, text: string) =>
  verified === false ? markedText(text) : text;

export const flatText = (text: string) =>
  text
    .replaceAll(/\p{Bidi_Control}/gu, "")
    .replaceAll(/[\s\p{Cc}]+/gu, " ")
    .trim();

export const markedRow = (text: string) => {
  const row = flatText(text);

  return row === "" ? "" : `${MARK}${row}`;
};
