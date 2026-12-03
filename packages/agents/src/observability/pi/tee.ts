/**
 * Two telemetry adapters as one, so a host that already passes pi a
 * `telemetry` keeps it when tracing is added: both receive every span pi
 * starts, each with its own parents and links.
 *
 * pi stores one carrier per task and submission. Tracing's keys go in it as
 * they are, and the other adapter's under `OTHER_PREFIX`, so neither reads
 * the other's (both may write `traceparent`). A carrier without any prefixed
 * key, such as one a server built from a request's headers, goes to both.
 */
import type {
  SpanLink,
  SpanOptions,
  TelemetryCarrier,
  TelemetryContext,
  TelemetryPropagation,
  TelemetrySpan
} from "@earendil-works/pi-telemetry";

const OTHER_PREFIX = "agents.tracing.other.";

type Side = "ours" | "theirs";

class TeeContext implements TelemetryContext {
  constructor(
    readonly roots: Roots,
    readonly ours: TelemetryContext,
    readonly theirs: TelemetryContext
  ) {}
  get metrics() {
    return this.theirs.metrics ?? this.ours.metrics;
  }
  get propagation(): TelemetryPropagation {
    return this.roots.propagation;
  }
  startSpan<T>(
    options: SpanOptions,
    callback: (span: TelemetrySpan) => T | Promise<T>
  ): Promise<T> {
    return this.ours.startSpan(side(options, "ours"), (ourSpan) =>
      this.theirs.startSpan(side(options, "theirs"), (theirSpan) =>
        callback(new TeeSpan(this.roots, ourSpan, theirSpan))
      )
    );
  }
}

class TeeSpan extends TeeContext implements TelemetrySpan {
  constructor(
    roots: Roots,
    readonly ourSpan: TelemetrySpan,
    readonly theirSpan: TelemetrySpan
  ) {
    super(roots, ourSpan, theirSpan);
  }
  addLink(link: SpanLink): void {
    this.ourSpan.addLink(linkFor(link, "ours"));
    this.theirSpan.addLink(linkFor(link, "theirs"));
  }
  addEvent(...args: Parameters<TelemetrySpan["addEvent"]>): void {
    this.ourSpan.addEvent(...args);
    this.theirSpan.addEvent(...args);
  }
  setAttributes(...args: Parameters<TelemetrySpan["setAttributes"]>): void {
    this.ourSpan.setAttributes(...args);
    this.theirSpan.setAttributes(...args);
  }
  setStatus(...args: Parameters<TelemetrySpan["setStatus"]>): void {
    this.ourSpan.setStatus(...args);
    this.theirSpan.setStatus(...args);
  }
}

/** A context's part for one adapter. A context from outside the tee goes to both as it is. */
const part = (context: TelemetryContext, which: Side) =>
  context instanceof TeeContext ? context[which] : context;

const linkFor = (link: SpanLink, which: Side): SpanLink => ({
  ...link,
  context: part(link.context, which)
});

const side = (options: SpanOptions, which: Side): SpanOptions =>
  options.links
    ? { ...options, links: options.links.map((link) => linkFor(link, which)) }
    : options;

class Roots {
  readonly root: TeeContext;
  readonly propagation: TelemetryPropagation;
  constructor(ours: TelemetryContext, theirs: TelemetryContext) {
    this.root = new TeeContext(this, ours, theirs);
    this.propagation = {
      inject: (context) => {
        const mine = part(context, "ours");
        const other = part(context, "theirs");
        const our = (mine.propagation ?? ours.propagation)?.inject(mine);
        const their = (other.propagation ?? theirs.propagation)?.inject(other);
        if (our === undefined && their === undefined) return undefined;
        const carrier: TelemetryCarrier = { ...our };
        for (const [key, value] of Object.entries(their ?? {}))
          carrier[OTHER_PREFIX + key] = value;
        return carrier;
      },
      extract: (carrier) => {
        const mine: TelemetryCarrier = {};
        const other: TelemetryCarrier = {};
        let prefixed = false;
        for (const [key, value] of Object.entries(carrier ?? {})) {
          if (key.startsWith(OTHER_PREFIX)) {
            prefixed = true;
            other[key.slice(OTHER_PREFIX.length)] = value;
          } else mine[key] = value;
        }
        const theirCarrier = prefixed ? other : carrier;
        return new TeeContext(
          this,
          ours.propagation?.extract(carrier && mine) ?? ours,
          theirs.propagation?.extract(theirCarrier) ?? theirs
        );
      }
    };
  }
}

/** `ours` and `theirs` as one telemetry context: both receive every span. */
export function teeTelemetry(
  ours: TelemetryContext,
  theirs: TelemetryContext
): TelemetryContext {
  return new Roots(ours, theirs).root;
}

/**
 * Tracing's own part of a context pi hands its hooks, which is the tee's
 * when there is one.
 */
export function ourPart(context: unknown): unknown {
  return context instanceof TeeContext ? context.ours : context;
}
