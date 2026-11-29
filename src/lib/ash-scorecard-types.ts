import type { Worker } from './ash-router';

export const taskTypes = ['game-logic','engine-scripting','bug-fix','refactor','tooling','writing','research','planning'] as const;
export type TaskType = typeof taskTypes[number];
export const verdicts = ['accepted','edited','rejected'] as const;
export type Verdict = typeof verdicts[number];

export interface WorkerFeedback {
  id: string;
  worker: Worker;
  role: 'author' | 'review' | 'follow-up' | null;
  taskType: TaskType | null;
  verdict: Verdict | null;
  rating: number | null;
  note: string | null;
}

export interface ScorecardRow {
  taskType: TaskType | null;
  worker: Worker;
  tasks: number;
  routingChoices: number;
  accepted: number;
  edited: number;
  rejected: number;
  noVerdict: number;
  typeVerdicts: number;
}
