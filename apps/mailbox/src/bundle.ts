import { loginTables } from "./mailbox-declaration.ts";

declare const __BUNDLE_VERSION__: string;

declare const __BUNDLE_COMMIT__: string;

export const bundle = {
  commit: __BUNDLE_COMMIT__,
  loginTables,
  version: __BUNDLE_VERSION__,
};
