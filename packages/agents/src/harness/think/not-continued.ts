/**
 * What a turn's end says when it was interrupted and the app declined to
 * continue it: Think's released words. ThinkHarness gives them to the turn
 * definition, and an operation that ended this way carries them as its
 * `reason`, which the harness-backed Think reads.
 *
 * @internal
 */
export const TURN_NOT_CONTINUED =
  "Submission was interrupted and automatic continuation was declined.";

/**
 * The longest text a given-up operation carries of what its last model
 * call failed with (`ThinkOperationResult.gaveUpWith`): a longer message is
 * cut to this, in the run's stored result and in its checkpoint.
 *
 * @internal
 */
export const GAVE_UP_TEXT_MAX = 2000;
