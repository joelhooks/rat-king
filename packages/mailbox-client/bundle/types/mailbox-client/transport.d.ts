import { Transport } from "../lexicon/transport.js";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import type { RuntimeIdentity } from "./identity.js";
export declare const transportLayer: (endpoint: string, audience: string, identity: RuntimeIdentity) => Layer.Layer<Transport, never, HttpClient.HttpClient>;
