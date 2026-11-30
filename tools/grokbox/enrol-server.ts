#!/usr/bin/env node
import { NodeRuntime } from "@effect/platform-node";

import { enrolServer } from "./enrol/main.ts";

NodeRuntime.runMain(enrolServer());
