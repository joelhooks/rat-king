import type { Request } from "express";
import { ipKeyGenerator } from "express-rate-limit";

const LOOPBACK = /^(?:127\.|::1$|::ffff:127\.)/u;

export const directLoopback = (request: Request) =>
  LOOPBACK.test(request.socket.remoteAddress ?? "") &&
  request.get("x-forwarded-for") === undefined;

export const urlHost = (host: string) =>
  host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;

export const callerKey = (request: Request, fallback: string) => {
  const address = request.ip;

  return address === undefined || LOOPBACK.test(address)
    ? fallback
    : `ip:${ipKeyGenerator(address)}`;
};

export const windowLimiter = (perMinute: number) => {
  const windows = new Map<string, { count: number; start: number }>();

  const check = (key: string) => {
    const now = performance.now();

    const found = windows.get(key);

    if (found === undefined || now - found.start >= 60_000) {
      windows.set(key, { count: 1, start: now });

      return 0;
    }

    found.count += 1;

    return found.count > perMinute
      ? Math.ceil((found.start + 60_000 - now) / 1000)
      : 0;
  };

  const prune = () => {
    const now = performance.now();

    for (const [key, found] of windows) {
      if (now - found.start >= 60_000) {
        windows.delete(key);
      }
    }

    return windows.size;
  };

  return { check, prune, size: () => windows.size };
};
