// The end-to-end suite for this module (src/browser-tests/, `pnpm run
// test:browser`) needs Chromium and a real `wrangler dev`, so it is not in the
// package's default `test` target and pull-request CI does not run it; the
// nightly workflow does. Run it when you change this module.
export {
  CdpConnection,
  CdpSession,
  connectUrl,
  type CdpSendOptions,
  type CdpAttachOptions,
  type CdpConnectionOptions,
  type CdpCommandMethod,
  type CdpCommandParams,
  type CdpCommandResult,
  type CdpEvent,
  type CdpEventFilter,
  type CdpEventHandler,
  type CdpEventMethod,
  type CdpEventParams,
  type CdpSendArgs,
  type CdpWaitForOptions
} from "./cdp-connection";

export {
  connectBrowser,
  connectBrowserSession,
  createBrowserSession,
  deleteBrowserSession,
  getBrowserRecording,
  listBrowserTargets,
  BrowserRenderingError,
  type BrowserBinding,
  type BrowserRecording,
  type BrowserSessionGuardrails,
  type BrowserSessionInfo,
  type BrowserTargetInfo,
  type ConnectBrowserOptions,
  type ConnectBrowserSessionOptions,
  type ConnectChromiumBrowserOptions,
  type ConnectKitesurfBrowserOptions
} from "./browser-run";

export {
  DEFAULT_SWEEP_IDLE_MS,
  DurableBrowserSessionStore,
  type BrowserSessionLock,
  type BrowserSessionStore,
  type ListableBrowserSessionStore,
  type StoredBrowserSession
} from "./session-store";

export {
  Browser,
  MAX_BROWSER_SCOPES,
  type BrowserConnection,
  type BrowserConnectOptions,
  type BrowserOptions,
  type BrowserInternalHosts,
  type BrowserProvider,
  type ResolvedBrowser
} from "./browser";

export { DEFAULT_BROWSER_SCOPE, conversationScope } from "./scope";

export type { BrowserHostObserver, BrowserHostTab } from "./observer";

export type { BrowserFunction, BrowserFunctionDocs } from "./browser-functions";

export {
  InternalHostRouter,
  MAX_INTERNAL_HOSTS,
  type InternalWorkerHost,
  type InternalHost,
  type InternalHostInfo,
  type InternalHostMessage,
  type InternalHostRouterLoopback,
  type InternalHostRouterProps,
  type InternalHostsOptions,
  type JsonSchemaObject,
  type TargetOf,
  type TargetSchema,
  type TypedTargetSchema
} from "./internal-hosts";

export {
  browserRun,
  type BrowserRunOptions,
  type BrowserRunProvider
} from "./providers/browser-run";

export {
  browserContent,
  browserExtract,
  browserLinks,
  browserMarkdown,
  browserPdf,
  browserScrape,
  browserScreenshot,
  browserSnapshot,
  runQuickAction,
  type QuickAction,
  type QuickActionBinary,
  type QuickActionBinding,
  type QuickActionCommonOptions,
  type QuickActionExtractInput,
  type QuickActionInput,
  type QuickActionPage,
  type QuickActionScrapeInput,
  type QuickActionScrapeResult,
  type QuickActionScreenshotInput,
  type QuickActionSnapshot
} from "./quick-actions";

export {
  loadCdpSpec,
  normalizeCdpSpec,
  type CdpField,
  type CdpItems,
  type CdpSpecSource,
  type RawCdpProtocol,
  type SearchableCdpSpec
} from "./spec";

export {
  ACTIVE_PAGE_SESSION,
  BrowserSession,
  type BrowserAttachInput,
  type BrowserDebugLogInput,
  type BrowserNewTab,
  type BrowserSendInput,
  type BrowserSessionOptions,
  type BrowserSessionReport,
  type BrowserSource,
  type BrowserLockOptions
} from "./session";

export type {
  BrowserLiveView,
  BrowserLiveViewTarget,
  BrowserLiveViewUrl,
  LiveViewMode
} from "./live-view";

export {
  BrowserConnector,
  DEFAULT_EXEC_SWEEP_IDLE_MS,
  type BrowserConnectorOptions,
  type BrowserConnectorSessionOptions,
  type BrowserConnectorSweepOptions,
  type BrowserConnectorSweepResult
} from "./connector";

/**
 * The facet class `createBrowserTools` runs on, re-exported so a Worker entry
 * can `export { CodemodeRuntime } from "agents/browser"` without a direct
 * `@cloudflare/codemode` dependency.
 *
 * @deprecated Only the deprecated `createBrowserTools` needs it;
 * `browserTool` doesn't.
 */
export { CodemodeRuntime } from "@cloudflare/codemode";
