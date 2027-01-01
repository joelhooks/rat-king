import { Effect, FileSystem } from "effect";

const memoryDir = "/dev/shm";

export const fixtureDir = Effect.gen(function* fixtureDir() {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs
    .makeTempDirectoryScoped({ directory: memoryDir, prefix: "door-" })
    .pipe(Effect.catch(() => fs.makeTempDirectoryScoped({ prefix: "door-" })));
});
