/**
 * The live wake grid: when a Durable Object looks at work that is running.
 *
 * A running Task run keeps a wake job close by, so a reset that kills its
 * attempt is noticed. That wake has no exact time of its own, only "again
 * soon", so it goes to the next point of a grid instead of "a while from
 * now". A root and every sub-agent below it share one grid. A sub-agent has
 * no alarm and is woken through its root, so all their live wakes land on
 * the same millisecond and one alarm serves the whole tree. Timed from "now"
 * they never coincided, and each running sub-agent woke the root on its own
 * (#4046).
 */

/**
 * The distance between two live wakes, and so the farthest one may be.
 *
 * Nine seconds, because an object with nothing pending leaves memory after
 * 10 s idle, and an attempt that waits only on an in-memory promise has
 * nothing pending: a wake every 10 s or more would lose it (measured in
 * local workerd: at 10 s sometimes, at 11 s every time). It also keeps a
 * tree at 6.7 wakes a minute, under the 10 alarm re-arms a minute that
 * Cloudflare warns about.
 */
export const LIVE_WAKE_MS = 9_000;

/**
 * Where a tree's grid lies: milliseconds in `[0, LIVE_WAKE_MS)`, from its
 * root's identity (FNV-1a), so that different trees do not all wake in the
 * same millisecond.
 */
export function liveWakePhase(treeRoot: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < treeRoot.length; i++) {
    hash = Math.imul(hash ^ treeRoot.charCodeAt(i), 0x01000193);
  }
  return (hash >>> 0) % LIVE_WAKE_MS;
}

/** The first grid point strictly after `now`. */
export function nextLiveWake(phase: number, now: number): number {
  const passed = Math.floor((now - phase) / LIVE_WAKE_MS);
  return phase + (passed + 1) * LIVE_WAKE_MS;
}

/** Whether `time` is a grid point, as every live wake's time is. */
export function isLiveWake(phase: number, time: number): boolean {
  return (time - phase) % LIVE_WAKE_MS === 0;
}

const liveWakePhases = new WeakMap<object, () => number>();

/** @internal The Lifecycle registers how `target` finds its tree's grid. */
export function registerLiveWakePhase(
  target: object,
  phase: () => number
): void {
  liveWakePhases.set(target, phase);
}

/**
 * @internal The phase of the grid an object's live wakes belong on.
 * `lifecycle` is its Lifecycle or a capability's services object. Read it
 * when it is needed and do not keep it: a sub-agent learns who its root is
 * during startup.
 */
export function liveWakePhaseOf(lifecycle: object): number {
  return liveWakePhases.get(lifecycle)?.() ?? 0;
}
