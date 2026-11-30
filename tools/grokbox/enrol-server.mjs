#!/usr/bin/env node
import { NodeRuntime } from "@effect/platform-node";

import { tailscaleWhois } from "./enrol/adapters.ts";
import { enrolServer } from "./enrol/main.ts";

NodeRuntime.runMain(enrolServer(tailscaleWhois));
