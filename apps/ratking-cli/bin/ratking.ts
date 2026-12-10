#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";

import { main } from "../src/main.ts";

NodeRuntime.runMain(main(process.argv.slice(2)));
