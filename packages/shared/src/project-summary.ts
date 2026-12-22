import { z } from 'zod';

export const projectSummaryStatuses = ['idle', 'generating', 'error'] as const;
export type ProjectSummaryStatus = (typeof projectSummaryStatuses)[number];

export const projectSummarySources = ['llm', 'acp', 'heuristic'] as const;
export type ProjectSummarySource = (typeof projectSummarySources)[number];

export const projectSummaryWorkItemSchema = z.object({
  title: z.string().min(1),
  status: z.enum(['running', 'waiting', 'idle', 'blocked']).default('idle'),
  agentId: z.string().optional(),
  sessionId: z.string().optional(),
  summary: z.string().default(''),
  updatedAt: z.string().optional()
});
export type ProjectSummaryWorkItem = z.infer<typeof projectSummaryWorkItemSchema>;

export const projectSummaryBlockerSchema = z.object({
  level: z.enum(['urgent', 'warn']).default('warn'),
  title: z.string().min(1),
  reason: z.string().default(''),
  sessionId: z.string().optional(),
  agentId: z.string().optional(),
  suggestedAction: z.string().optional()
});
export type ProjectSummaryBlocker = z.infer<typeof projectSummaryBlockerSchema>;

export const projectSummaryCompletedItemSchema = z.object({
  title: z.string().min(1),
  outcome: z.string().default(''),
  sessionId: z.string().optional(),
  agentId: z.string().optional(),
  completedAt: z.string().optional()
});
export type ProjectSummaryCompletedItem = z.infer<typeof projectSummaryCompletedItemSchema>;

export const projectSummaryPayloadSchema = z.object({
  headline: z.string().default(''),
  stage: z.string().optional(),
  activeWork: z.array(projectSummaryWorkItemSchema).default([]),
  blockers: z.array(projectSummaryBlockerSchema).default([]),
  recentCompleted: z.array(projectSummaryCompletedItemSchema).default([]),
  keyDecisions: z.array(z.string()).default([]),
  nextSteps: z.array(z.string()).default([])
});
export type ProjectSummaryPayload = z.infer<typeof projectSummaryPayloadSchema>;

export interface ProjectSummaryRecord {
  projectId: string;
  cwd: string;
  revision: number;
  status: ProjectSummaryStatus;
  source: ProjectSummarySource;
  modelUsed?: string | null;
  watermarkTaskUpdatedAt?: string | null;
  gitHeadSha?: string | null;
  summary: ProjectSummaryPayload;
  error?: string | null;
  generatedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectRepoPulse {
  isGitRepo: boolean;
  branch?: string;
  headSha?: string;
  dirtyCount: number;
  dirtyFiles: string[];
  recentCommits: Array<{ sha: string; message: string; date?: string }>;
}

export interface ProjectUsageSnapshot {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  costUsd: number;
}

export interface ProjectLiveSessionStats {
  totalSessions: number;
  activeSessions: number;
  runningSessions: number;
  waitingPermissionSessions: number;
  failedSessions: number;
  totalTasks: number;
  completedTasks: number;
  agentBreakdown: Array<{ agentId: string; sessions: number; running: number }>;
}

export interface ProjectLiveAlert {
  level: 'urgent' | 'warn';
  kind: 'permission' | 'failed' | 'interrupted';
  sessionId: string;
  sessionTitle: string;
  agentId: string;
  detail: string;
  updatedAt: string;
}

export interface ProjectMetaPatch {
  name?: string | null;
  description?: string | null;
  defaultAgentId?: string | null;
  autoSummarize?: boolean;
}

export const projectMetaPatchSchema = z.object({
  name: z.string().trim().max(120).nullable().optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  defaultAgentId: z.string().trim().max(64).nullable().optional(),
  autoSummarize: z.boolean().optional()
});
