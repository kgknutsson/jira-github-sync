/**
 * Forward-only status ordering helpers for blocking accidental backward moves in Jira.
 *
 * @module utils/statusDirection
 */
import type { TransitionDirection } from '../config/types';

/** Effective move direction for a transition/deploy step (`step.direction ?? options.defaultDirection`). */
export function effectiveDirection(
  stepDirection: TransitionDirection | undefined,
  defaultDirection: TransitionDirection
): TransitionDirection {
  return stepDirection ?? defaultDirection;
}

/**
 * Returns `true` when both statuses appear in `statusOrder` and `currentStatus` is strictly
 * further along the workflow than `targetStatus`.
 */
export function isBackwardTransition(
  currentStatus: string | null,
  targetStatus: string,
  statusRank: ReadonlyMap<string, number>
): boolean {
  if (!currentStatus) return false;
  const fromRank = statusRank.get(currentStatus);
  const toRank = statusRank.get(targetStatus);
  if (fromRank === undefined || toRank === undefined) return false;
  return fromRank > toRank;
}
