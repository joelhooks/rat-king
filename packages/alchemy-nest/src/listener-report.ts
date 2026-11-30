export interface ListenerRow {
  readonly line: string;
  readonly address: string;
  readonly port: number;
  readonly unit: string | undefined;
}

const holder = (line: string) => {
  const found = /users:\(\("(?<name>[^"]+)",pid=(?<pid>\d+)/u.exec(
    line
  )?.groups;

  return found === undefined
    ? "an unknown process"
    : `${found.name ?? "?"} (pid ${found.pid ?? "?"})`;
};

export const foreignWording = (row: ListenerRow) =>
  `port ${row.port} held by ${holder(row.line)}, not a Rat King unit`;

const seenWording = (row: ListenerRow) =>
  `${row.address}:${row.port} ${holder(row.line)}`;

export const unique = (rows: readonly string[]) => [...new Set(rows)];

export const foreignReport = (rows: readonly ListenerRow[]) =>
  unique(rows.map(foreignWording));

export const mismatchReport = (
  owned: readonly ListenerRow[],
  foreign: readonly ListenerRow[]
) =>
  [
    ...foreignReport(foreign),
    `listeners seen: ${unique(owned.map(seenWording)).join(", ")}`,
  ].join("; ");
