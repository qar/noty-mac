import type { AutomationDelivery, WorkItemContent } from './automation-rules';

export interface AutomationRunContext {
  ruleId: string;
  key: string;
  channelId: string;
  baseUrl: string;
  workspace: string;
  projectId: string;
  issueId: string;
  issueUrl: string;
  item: WorkItemContent;
  comment: string;
  change: string;
  workingDirectory?: string;
  reportFile?: string;
  delivery?: AutomationDelivery & { assigneeId: string; worktreesDirectory: string };
}
