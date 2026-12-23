/**
 * The instrumentation scope of every pi span. The version is the span shapes'
 * own, not the package's: bump it when they change, so queries can tell old
 * spans from new.
 */
export const SCOPE = { name: "agents/observability/pi", version: "1" } as const;
