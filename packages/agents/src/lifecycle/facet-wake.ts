import type { LifecycleRouteAddress } from "./capability";

/**
 * How a Lifecycle, or a capability's services object, arms a facet wake at
 * the root. Kept apart from the Lifecycle itself so a capability can reach
 * it without loading the Durable Object runtime.
 */
const facetWakeArmers = new WeakMap<
  object,
  (address: LifecycleRouteAddress, time: number) => Promise<void>
>();

/** @internal The Lifecycle registers how `target` arms a facet wake. */
export function registerFacetWakeArmer(
  target: object,
  arm: (address: LifecycleRouteAddress, time: number) => Promise<void>
): void {
  facetWakeArmers.set(target, arm);
}

/**
 * @internal At the root: hold a wake job for a facet path at `time`. For a
 * capability moving a wake it used to mirror for a facet onto the facet
 * wake, once, when the root starts. `lifecycle` is the Lifecycle or a
 * capability's services object. It carries the lowest stamp, so any report
 * from the facet itself wins over it.
 */
export function armFacetWake(
  lifecycle: object,
  address: LifecycleRouteAddress,
  time: number
): Promise<void> {
  return facetWakeArmers.get(lifecycle)?.(address, time) ?? Promise.resolve();
}
