import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { AgentName, scriptSecretName } from "@rat-king/ratking-client/name";
import { Effect, FileSystem } from "effect";
import { expect } from "vitest";

import { decodeServeStatus } from "../src/hosted/exposure.ts";

const credential = /^LoadCredential=(?<slot>[^:\n]+):[^\n]+\.identity$/mu;

it.effect.prop(
  "systemd credential slots follow the Rat King script identity lookup",
  [AgentName],
  ([name]) =>
    Effect.gen(function* credentialSlot() {
      const fs = yield* FileSystem.FileSystem;

      const unit = yield* fs.readFileString(
        `${import.meta.dirname}/../deploy/ratking-mcp-hosted@.service`
      );

      const slot = credential.exec(unit)?.groups?.slot;

      const slug = name.replace("/", "-");

      expect(slot?.replace("%i", slug)).toBe(scriptSecretName(name));
    }).pipe(Effect.provide(NodeServices.layer))
);

it.effect(
  "Serve status matches the exact host and port across background and foreground listeners",
  () =>
    Effect.gen(function* served() {
      const fs = yield* FileSystem.FileSystem;

      const fixture = yield* fs.readFileString(
        `${import.meta.dirname}/fixtures/serve-status.json`
      );

      const match = (url: string) => decodeServeStatus(fixture, new URL(url));

      expect(match("https://connector.example.invalid:8443")).toEqual({
        exposure: "public",
        paths: ["/mcp", "/token"],
      });
      expect(match("https://connector.example.invalid:10000")).toEqual({
        exposure: "tailnet",
        paths: ["/mcp"],
      });
      expect(match("https://connector.example.invalid")).toEqual({
        exposure: "tailnet",
        paths: ["/"],
      });
      expect(match("https://other.example.invalid:8443")).toEqual({
        exposure: "unmapped",
        paths: [],
      });
    }).pipe(Effect.provide(NodeServices.layer))
);
