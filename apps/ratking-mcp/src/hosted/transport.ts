/* oxlint-disable unicorn/prefer-add-event-listener -- MCP SDK transports expose handler properties, not EventTarget. */
// @effect-diagnostics asyncFunction:off -- This adapter only re-types the official MCP SDK transport Promise boundary.
import type {
  Transport,
  TransportSendOptions,
} from "@modelcontextprotocol/sdk/shared/transport.js";
import type {
  JSONRPCMessage,
  MessageExtraInfo,
} from "@modelcontextprotocol/sdk/types.js";

export interface SdkTransport {
  readonly start: () => Promise<void>;
  readonly send: (
    message: JSONRPCMessage,
    options?: TransportSendOptions
  ) => Promise<void>;
  readonly close: () => Promise<void>;
  onclose?: (() => void) | undefined;
  onerror?: ((error: Error) => void) | undefined;
  onmessage?:
    | ((message: JSONRPCMessage, extra?: MessageExtraInfo) => void)
    | undefined;
  setProtocolVersion?: (version: string) => void;
}

export const bridgeTransport = (inner: SdkTransport) => {
  const outer: Transport = {
    close: async () => {
      await inner.close();
    },
    send: async (message, options) => {
      await inner.send(message, options);
    },
    setProtocolVersion: (version) => {
      inner.setProtocolVersion?.(version);
    },
    start: async () => {
      inner.onclose = () => {
        outer.onclose?.();
      };

      inner.onerror = (error) => {
        outer.onerror?.(error);
      };

      inner.onmessage = (message, extra) => {
        outer.onmessage?.(message, extra);
      };

      await inner.start();
    },
  };

  return outer;
};
