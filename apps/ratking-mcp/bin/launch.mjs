import { closeSync, openSync, readSync } from "node:fs";

import { revision } from "./revision.mjs";

const launch = async () => {
  if (
    process.argv.length === 3 &&
    process.argv[2] === "--t3" &&
    (process.env.T3CODE_THREAD_ID?.trim() ?? "") !== ""
  ) {
    try {
      const file = new URL("../dist/t3.mjs", import.meta.url);
      const source = revision();
      const header = `const __ratkingSource = "${source}";`;
      const bytes = Buffer.alloc(header.length);
      const fd = openSync(file, "r");

      try {
        readSync(fd, bytes);
      } finally {
        closeSync(fd);
      }

      if (bytes.toString() !== header) {
        throw new Error("Stale T3 bundle");
      }

      file.searchParams.set("source", source);
      await import(file.href);

      return;
    } catch {
      process.stderr.write(
        "Rat King: missing, stale or unreadable T3 bundle; running from source. Rebuild with pnpm --filter @rat-king/ratking-mcp bundle.\n"
      );
    }
  }

  await import("./serve.ts");
};

await launch();
