/**
 * Content recording settings shared by OTLP tracing and its instrumentations.
 */

/**
 * One rung of the recording ladder: a boolean, or a function asked each time
 * content is recorded, so a setting can change at runtime.
 */
export type Recording = boolean | (() => boolean);

/**
 * What content OTLP spans record. `content` turns every kind on or off at
 * once, and a kind set on its own overrides it. Content is on by default.
 */
export type TracingContent = {
  /** Every kind below that isn't set on its own. */
  readonly content?: Recording;
  /** Model input and output messages. */
  readonly messages?: Recording;
  /** System instructions on model calls, separate from input messages. */
  readonly systemInstructions?: Recording;
  /** Error text in OTLP span statuses. Failure type and status are always recorded. */
  readonly errors?: Recording;
  /** Tool definitions in full: descriptions and parameter schemas. */
  readonly tools?: Recording;
  /** Tool call arguments and results. */
  readonly toolCalls?: Recording;
};

/**
 * Whether `options` records `key` now: a kind set on its own overrides
 * `content`, then `fallback` (on for OTLP). A callback that throws fails closed.
 */
export function records(
  options: TracingContent,
  key: Exclude<keyof TracingContent, "content">,
  fallback = true
): boolean {
  const setting = options[key] ?? options.content ?? fallback;
  if (typeof setting === "boolean") return setting;
  try {
    return setting() === true;
  } catch {
    return false;
  }
}
