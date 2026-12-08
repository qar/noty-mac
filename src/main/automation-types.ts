import type { AutomationDelivery, ProjectPlaneEvent, WorkItemContent } from './automation-rules';
import type { WorkflowExecutionContext } from './workflow-types';

interface AutomationRunOptions {
  ruleId: string;
  key: string;
  channelId: string;
  args?: string[];
  worktreesDirectory?: string;
}

export interface PlaneProjectEvent {
  key: string;
  kind?: ProjectPlaneEvent;
  timestamp: number;
  comment: string;
  change: string;
}

export interface PlaneAutomationRunContext extends AutomationRunOptions {
  source?: undefined;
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
  projectEvents?: {
    pending: PlaneProjectEvent[];
    receivedKeys: string[];
    cleanedContexts?: WorkflowExecutionContext[];
  };
}

export interface NtfyAutomationRunContext extends AutomationRunOptions {
  source: 'ntfy';
  project: string;
  title: string;
  message: string;
}

export type AutomationRunContext = PlaneAutomationRunContext | NtfyAutomationRunContext;
