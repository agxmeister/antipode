import type { EventRows } from '../core/coordinator/coordinator.ts';
import type { Event } from '../core/domain/events.ts';
import type { Stage, StageUsage } from '../core/domain/stage.ts';
import type { Task } from '../core/domain/task.ts';

/** What an output hook gets: the valid output of a finished Stage attempt. */
export interface StageOutputInput {
  task: Task;
  stage: Stage;
  output: unknown;
  usage: StageUsage | null;
}

/** An event with the rows that belong to it, written in its transaction only when it applies (AD-3). */
export interface HookResult {
  event: Event;
  rows: EventRows;
}

/**
 * Maps a Role's valid output that has no fixed event to one (filled by 1-8, 1-9, 1-10). Returning
 * undefined fails the Stage `unhandled_output`.
 */
export type OutputHook = (input: StageOutputInput) => Event | HookResult | undefined | Promise<Event | HookResult | undefined>;
