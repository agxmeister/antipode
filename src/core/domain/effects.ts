import { z } from 'zod';

const id = z.string().min(1);

/**
 * Effects a transition schedules; they run after commit, in insertion order (AD-3). Handlers are
 * registered by `kind` from the composition root; a kind without a handler fails `no_handler`.
 */
export const effectSchema = z.discriminatedUnion('kind', [
  /** Launch one `claude -p` Stage attempt; its `stages` row already exists as `starting`. */
  z.strictObject({ kind: z.literal('start_stage'), stage_id: id, task_id: id, role: z.string().min(1), attempt: z.int().positive() }),
  /** Signal a Stage the Coordinator has already marked `cancelled(<reason>)`. */
  z.strictObject({ kind: z.literal('cancel_stage'), stage_id: id, task_id: id, reason: z.string().min(1) }),
  /** Run the Recipe `test` step for state `testing`; emits `test_passed` or `test_failed` with this `stage_id`. */
  z.strictObject({ kind: z.literal('run_test_step'), stage_id: id, task_id: id, attempt: z.int().positive() }),
  /**
   * The `integrating` Stage (AD-13): rebase on `origin/main`, run the `test` step, then launch the Validator
   * on this `stage_id`, whose pass fast-forwards and pushes `main`. Its `stages` row already exists as `starting`.
   */
  z.strictObject({ kind: z.literal('integrate'), stage_id: id, task_id: id, attempt: z.int().positive() }),
  /** Run the Recipe `release` step if declared (AD-13). */
  z.strictObject({ kind: z.literal('run_release'), task_id: id }),
  /** Remove the Task worktree after `released`; the Branch is kept (AD-5). */
  z.strictObject({ kind: z.literal('remove_worktree'), task_id: id }),
  /** Remove a released bootstrap's worktree, its local Branch and the Branch on `origin` (AD-13). */
  z.strictObject({ kind: z.literal('delete_branch'), task_id: id }),
  /** Create the Task's Branch `antipod/<task_no>-<slug>` and worktree from `config_sha` (AD-5); on `approved`. */
  z.strictObject({ kind: z.literal('prepare_branch'), task_id: id }),
  /**
   * Write `.antipod/tasks/<task_no>.yaml` from the rows and commit it on the Branch, the first such
   * commit also removing the source inbox file (AD-21); the first effect on entering `implementing`.
   */
  z.strictObject({ kind: z.literal('commit_contract'), task_id: id }),
  /** Fetch the Project, fast-forward `_main` and import new inbox files (AD-5). */
  z.strictObject({ kind: z.literal('scan_inbox'), project_id: id }),
  /** The Mac was asleep for `gap_ms`; one per Project with an ACTIVE Task (AD-18). */
  z.strictObject({ kind: z.literal('back_online'), project_id: id, gap_ms: z.int().nonnegative() }),
  /** Strip the keyboard of the Task's card of Review round `round`; a new round has begun (AD-10). */
  z.strictObject({ kind: z.literal('retire_card'), task_id: id, round: z.int().positive() }),
  /**
   * Record the cost sample of a Stage whose result event carried `usage`, then take a fresh window reading
   * for its share (AD-12); queued with the event, written by `core/coordinator/usage.ts` only.
   */
  z.strictObject({ kind: z.literal('record_cost_sample'), stage_id: id }),
  /** An Owner-facing card or notice of kind `notice_kind`, rendered by a `cards/` template of the Telegram adapter. */
  z.strictObject({
    kind: z.literal('notify'),
    notice_kind: z.string().min(1),
    task_id: id.optional(),
    project_id: id.optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
  }),
]);

export type Effect = z.infer<typeof effectSchema>;
export type EffectKind = Effect['kind'];
export type EffectOf<K extends EffectKind> = Extract<Effect, { kind: K }>;

export const effectStatusSchema = z.enum(['pending', 'done', 'failed']);
export type EffectStatus = z.infer<typeof effectStatusSchema>;

/** One row of `effects`. `effect_id` is the idempotency key handlers rely on (AD-3). */
export interface EffectRow {
  effect_id: string;
  task_id: string | null;
  kind: EffectKind;
  effect: Effect;
  status: EffectStatus;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}
