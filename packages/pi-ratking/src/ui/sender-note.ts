import { senderNote } from "@rat-king/ratking-client/sender-text";

import { oneLine } from "./text.ts";
import type { Paint } from "./text.ts";

export const noteFor = (
  value: Parameters<typeof senderNote>[0],
  theme: Paint
): string => {
  const note = oneLine(senderNote(value));

  return note === "" ? "" : theme.fg("warning", ` ${note}`);
};
