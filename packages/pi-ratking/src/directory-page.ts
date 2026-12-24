import type * as ListNames from "@rat-king/lexicon/identity.listNames";
import * as Deadline from "@rat-king/mailbox-client/deadline";
import { ServiceIssuer } from "@rat-king/ratking-client/config";
import type { SettingsValue } from "@rat-king/ratking-client/config";
import { matchesName } from "@rat-king/ratking-client/directory-view";
import type { RatKing } from "@rat-king/ratking-client/ratking";
import { Effect, Option, Result, Schema } from "effect";

export const DirectoryStatus = Schema.Literals([
  "live",
  "idle",
  "retired",
  "unknown",
]);

const renderPage = (page: ListNames.OutputValue, match: string | undefined) => {
  const lines: string[] = [];
  let { cursor } = page;
  let previous: string | undefined;

  for (const entry of page.names) {
    if (match !== undefined && !matchesName(entry.name, match)) {
      previous = entry.name;
      continue;
    }

    const did =
      entry.did.length > 512 ? `${entry.did.slice(0, 512)}…` : entry.did;

    const line = `- ${entry.name} · ${did} · ${entry.status ?? "non-retired"}${entry.roleTarget === true ? " · role target" : ""}${entry.parent === undefined ? "" : ` · child of ${entry.parent.name}`}`;

    if (new TextEncoder().encode([...lines, line].join("\n")).length > 3500) {
      cursor = previous;
      break;
    }

    lines.push(line);
    previous = entry.name;
  }

  return { cursor, lines };
};

interface DirectoryParams {
  readonly all?: boolean;
  readonly cursor?: string;
  readonly limit?: number;
  readonly match?: string;
  readonly offset?: number;
  readonly status?: unknown;
}

const directoryRequest = (
  params: DirectoryParams,
  cursor: string | undefined,
  offset: number,
  statuses: readonly string[]
) => {
  const request: ListNames.ParamsValue = {
    limit: Math.min(offset > 0 ? offset : (params.limit ?? 50), 100),
  };

  if (params.all !== undefined) {
    Object.assign(request, { all: params.all });
  }

  if (cursor !== undefined) {
    Object.assign(request, { cursor });
  }

  if (params.match !== undefined) {
    Object.assign(request, { match: params.match });
  }

  if (statuses.length > 0) {
    Object.assign(request, { status: statuses.join(",") });
  }

  return request;
};

const retiredNotice = "Retired hidden; use status: retired or all: true.";

export const directorySearch = Effect.fn("RatKing.directorySearch")(
  function* directorySearch(
    ratking: Pick<typeof RatKing.Service, "directory" | "list">,
    match: string | undefined,
    settings: Pick<SettingsValue, "reserved" | "issuer">
  ) {
    const service = Option.exists(settings.issuer, Schema.is(ServiceIssuer));
    const plain = match === undefined || match === "";

    if (plain && !service) {
      return { entries: yield* ratking.list, notice: retiredNotice };
    }

    const entries = new Map<
      string,
      Effect.Success<typeof ratking.list>[number]
    >();

    for (const [name, entry] of Object.entries(settings.reserved)) {
      if (plain || matchesName(name, match)) {
        entries.set(name, {
          aliases: entry.aliases ?? [],
          did: entry.did,
          name,
          reserved: true,
        });
      }
    }

    const filters = plain ? { limit: 100 } : { limit: 100, match };
    const visited = new Set<string>();
    let cursor: string | undefined;

    const visible = (entry: {
      readonly name: string;
      readonly status?: string | undefined;
    }) =>
      entry.status !== "retired" && (plain || matchesName(entry.name, match));

    const scan = Effect.gen(function* scanMatches() {
      for (let index = 0; index < 20; index += 1) {
        const request = service
          ? directoryRequest(filters, cursor, 0, ["live", "idle", "unknown"])
          : directoryRequest({ ...filters, all: true }, cursor, 0, []);

        const result = yield* ratking.directory(request).pipe(Effect.result);

        if (Result.isFailure(result)) {
          if (cursor === undefined) {
            for (const entry of yield* ratking.list) {
              if (visible(entry) && !entries.has(entry.name)) {
                entries.set(entry.name, entry);
              }
            }
          }

          return false;
        }

        const page = result.success;

        if (page.cursor !== undefined && visited.has(page.cursor)) {
          return false;
        }

        for (const entry of page.names) {
          if (!visible(entry)) {
            continue;
          }

          const local = entries.get(entry.name);
          entries.set(entry.name, {
            ...entry,
            aliases: local?.aliases ?? [],
            did: local?.did ?? entry.did,
            reserved: local?.reserved ?? false,
          });
        }

        ({ cursor } = page);

        if (cursor === undefined) {
          return true;
        }

        visited.add(cursor);
      }

      return false;
    });

    const complete = yield* scan.pipe(Deadline.timeoutOption(20_000));
    let notice = retiredNotice;

    if (!Option.contains(complete, true)) {
      if (plain) {
        return {
          entries: [...entries.values()],
          notice: `${notice}\nPartial directory; use match: to search for a name.`,
        };
      }

      notice +=
        cursor === undefined
          ? "\nDirectory search unavailable; results may be incomplete. Try again with status: live or all: true."
          : `\nPartial search; continue with cursor: ${JSON.stringify(cursor)} and the same match.`;
    }

    return { entries: [...entries.values()], notice };
  }
);

export const directoryPage = Effect.fn("RatKing.directoryPage")(
  function* directoryPage(
    ratking: Pick<typeof RatKing.Service, "directory">,
    params: DirectoryParams
  ) {
    const status =
      params.status === undefined
        ? undefined
        : yield* Schema.decodeUnknownEffect(
            Schema.Union([DirectoryStatus, Schema.Array(DirectoryStatus)])
          )(params.status);

    const statuses = Schema.is(DirectoryStatus)(status)
      ? [status]
      : (status ?? []);

    let offset = params.offset ?? 0;

    if (
      offset > 0 &&
      params.all !== true &&
      statuses?.some((value) => value === "live" || value === "idle")
    ) {
      return "Live/idle pages use cursor: instead of offset:. Use `ratking snapshot` for inventory or look up a single named row.";
    }

    let { cursor } = params;
    let page: ListNames.OutputValue;

    do {
      page = yield* ratking.directory(
        directoryRequest(params, cursor, offset, statuses)
      );
      ({ cursor } = page);

      if (offset === 0) {
        break;
      }

      offset -= page.names.length;

      if (cursor === undefined) {
        return "0 shown · end of directory.";
      }
    } while (cursor !== undefined);

    const rendered = renderPage(
      offset === 0 ? page : { ...page, names: [] },
      params.match
    );

    return [
      `${rendered.lines.length} shown${page.scanned === undefined ? "" : ` · scanned ${page.scanned}`}`,
      ...rendered.lines,
      rendered.cursor === undefined
        ? "End of directory."
        : `More to scan; continue with cursor: ${JSON.stringify(rendered.cursor)} and the same filters.`,
      params.all === true || statuses?.includes("retired")
        ? ""
        : "Retired hidden; use status: retired or all: true.",
    ]
      .filter(Boolean)
      .join("\n");
  }
);
