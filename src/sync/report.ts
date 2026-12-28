import type { ResolvedTarget } from "./resolve";

export type WriteOutcome = "written" | "unchanged" | "stale" | "skipped";
export type RemoveOutcome = "removed" | "kept" | "skipped" | "missing" | "unknown";
export type EventOutcome = WriteOutcome | RemoveOutcome | "ignored" | "superseded" | "triggered" | "failed";

export interface WriteResult {
  readonly outcome: WriteOutcome;
  readonly path: string;
  readonly renamedFrom: string | undefined;
}

export interface RemoveResult {
  readonly outcome: RemoveOutcome;
  readonly path: string | undefined;
}

export interface TargetCounts {
  written: number;
  deleted: number;
  kept: number;
  skipped: number;
  unchanged: number;
  // Documents the listing no longer had, but that Outline did not confirm as gone.
  unconfirmed: number;
  readonly errors: string[];
  readonly notes: string[];
}

export interface TargetReport extends TargetCounts {
  readonly target: ResolvedTarget;
}

export interface RunReport {
  readonly trigger: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly docsWritten: number;
  readonly docsDeleted: number;
  readonly errors: number;
  readonly targets: readonly TargetReport[];
}

export function emptyCounts(): TargetCounts {
  return { written: 0, deleted: 0, kept: 0, skipped: 0, unchanged: 0, unconfirmed: 0, errors: [], notes: [] };
}
