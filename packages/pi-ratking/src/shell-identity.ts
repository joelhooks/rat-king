import {
  foreignSessionMarkers,
  piSessionStamp,
} from "@rat-king/ratking-client/session-markers";
import * as ConfigProvider from "effect/ConfigProvider";

export const shellIdentity = (env: Record<string, string | undefined>) => {
  const originalName = env.RATKING_NAME;

  const originalSession = env[piSessionStamp];

  for (const [, marker] of foreignSessionMarkers) {
    Reflect.deleteProperty(env, marker);
  }

  let ownedSession: string | undefined;

  const restore = (key: string, value: string | undefined) => {
    if (value === undefined) {
      Reflect.deleteProperty(env, key);
    } else {
      env[key] = value;
    }
  };

  return {
    config: () =>
      ConfigProvider.fromEnvRecord({ ...env, RATKING_NAME: originalName }),
    publish: (session: string, name: string) => {
      ownedSession = session;
      env.RATKING_NAME = name;
      env[piSessionStamp] = session;
    },
    reset: () => {
      if (ownedSession !== undefined && env[piSessionStamp] === ownedSession) {
        restore("RATKING_NAME", originalName);
        restore(piSessionStamp, originalSession);
      }

      ownedSession = undefined;
    },
  };
};

export type ShellIdentity = ReturnType<typeof shellIdentity>;
