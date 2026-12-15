import type {
  Project,
  ActiveAiPane,
  RemoveOptions,
  Workspace,
  WorkspaceWithStatus,
} from '../main/types';
import type {
  LocalAiCreateResult,
  LocalAiDetectionResult,
  LocalAiFinishedEvent,
  LocalAiOutputEvent,
  LocalAiProgram,
  LocalAiStartResult,
  LocalAiTemplateId,
} from '../main/local-ai-types';
import type { AppPreferences } from '../main/settings-types';
import type { AppNotification, Channel, ChannelOptions } from '../main/notification-types';
import type { CompleteWorkflowTaskInput, WorkflowDefinition, WorkflowRun, WorkflowRunInput, WorkflowSnapshot } from '../main/workflow-types';
import type { AutomationRulesSnapshot, EventProjectChoice, ProjectEventDraft } from '../main/automation-rules';
import type { ProcessingReport } from '../main/processing-report';

export type { AppPreferences } from '../main/settings-types';

export type DashboardView = import('../main/main-window').MainWindowView;

export interface JumpOutcome {
  success: boolean;
  reason?: string;
}

export interface WorkspaceApi {
  list(): Promise<WorkspaceWithStatus[]>;
  activeAiPanes(): Promise<ActiveAiPane[]>;
  jumpPane(paneId: string): Promise<JumpOutcome>;
  syncFromTmux(): Promise<void>;
  jump(id: string): Promise<JumpOutcome>;
  openInFinder(id: string): Promise<boolean>;
  rename(id: string, name: string): Promise<Workspace | null>;
  remove(id: string, opts?: RemoveOptions): Promise<boolean>;
  onUpdated(callback: () => void): () => void;
}

export interface ProjectsApi {
  list(): Promise<Project[]>;
  onUpdated(callback: () => void): () => void;
}

export type { Channel } from '../main/notification-types';

export interface IntegrationSnapshot {
  scriptSourcePath: string;
  installCommand: string;
  installed: {
    at: string | null;
    isOurs: boolean;
  };
  claudeMd: {
    path: string;
    exists: boolean;
    snippetInstalled: boolean;
  };
  snippet: string;
  notify: {
    scriptSourcePath: string;
    installCommand: string;
    installed: { at: string | null; isOurs: boolean };
  };
}

export interface UpdateCheckResult {
  updateAvailable: boolean;
  latestVersion?: string;
  releaseNotes?: string;
  assetSize?: number;
  error?: string;
}

export interface UpdateActionResult {
  success: boolean;
  error?: string;
}

export interface AppApi {
  workspace: WorkspaceApi;
  projects: ProjectsApi;
  workflow: {
    snapshot(): Promise<WorkflowSnapshot>;
    save(definition: WorkflowDefinition): Promise<WorkflowDefinition>;
    createRun(id: string, input: WorkflowRunInput): Promise<WorkflowRun>;
    completeTask(runId: string, taskId: string, input: CompleteWorkflowTaskInput): Promise<WorkflowRun>;
    skipTask(runId: string, taskId: string, reason: string): Promise<WorkflowRun>;
    executeTask(runId: string, taskId: string): Promise<WorkflowRun>;
    liveOutput(runId: string, taskId: string): Promise<{ attemptId: string; stdout: string; stderr: string } | null>;
    cancelTask(runId: string, taskId: string): Promise<boolean>;
    cleanupRun(runId: string): Promise<WorkflowRun>;
    onUpdated(callback: () => void): () => void;
    onTaskOutput(callback: (event: {
      runId: string; taskId: string; attemptId: string; stream: 'stdout' | 'stderr'; output: string; truncated: boolean;
    }) => void): () => void;
  };
  automation: {
    snapshot(): Promise<AutomationRulesSnapshot>;
    projects(channelId: string): Promise<EventProjectChoice[]>;
    saveRule(draft: ProjectEventDraft): Promise<void>;
    selectRepository(): Promise<string | null>;
    openDirectory(): Promise<void>;
    retry(runId: string): Promise<void>;
    processingReport(): Promise<ProcessingReport>;
  };
  getChannels(): Promise<Channel[]>;
  addChannel(name: string, url: string, options?: ChannelOptions): Promise<Channel[]>;
  removeChannel(id: string): Promise<Channel[]>;
  setPlaneApiKey(id: string, apiKey: string): Promise<Channel[]>;
  getNotifications(): Promise<AppNotification[]>;
  getSelectedNotification(): Promise<string | null>;
  retryNotificationAttachment(id: string): Promise<void>;
  markAsRead(id: string): Promise<AppNotification[]>;
  markManyAsRead(ids: string[]): Promise<AppNotification[]>;
  markAllAsRead(): Promise<AppNotification[]>;
  clearRead(): Promise<AppNotification[]>;
  setNotificationCompleted(id: string, completed: boolean): Promise<AppNotification[]>;
  setNotificationsDismissed(ids: string[], dismissed: boolean): Promise<AppNotification[]>;
  jumpToNotificationTarget(id: string, options?: { notificationIds?: string[] }): Promise<JumpOutcome>;
  onNewNotification(callback: () => void): () => void;
  onWindowShown(callback: () => void): () => void;
  onNotificationSelected(callback: (id: string) => void): () => void;
  onNotificationsUpdated(callback: () => void): () => void;
  getSettings(): Promise<AppPreferences>;
  updateSettings(settings: AppPreferences): Promise<AppPreferences>;
  selectProjectsDirectory(currentValue: string): Promise<string | null>;
  saveProjectsDirectory(directory: string): Promise<string>;
  selectWorktreesDirectory(currentValue: string): Promise<string | null>;
  saveWorktreesDirectory(directory: string): Promise<string>;
  getAppVersion(): Promise<string>;
  checkForUpdate(): Promise<UpdateCheckResult>;
  downloadUpdate(): Promise<UpdateActionResult>;
  applyUpdate(): Promise<UpdateActionResult>;
  onUpdateDownloadProgress(callback: (progress: number) => void): () => void;
  openSettings(): void;
  openNotificationSettings(): void;
  openNotifications(): void;
  desktop: {
    getPinned(): Promise<boolean>;
    setPinned(pinned: boolean): Promise<boolean>;
  };
  dashboard: {
    getInitialView(): Promise<DashboardView>;
    getSettingsTab(): Promise<'general' | 'channels'>;
    setView(view: DashboardView): void;
    onNavigate(callback: (view: DashboardView, settingsTab?: 'general' | 'channels') => void): () => void;
  };
  integration: {
    detect(): Promise<IntegrationSnapshot>;
    copy(text: string): Promise<boolean>;
    openClaudeDir(): Promise<{ opened: boolean; reason?: string }>;
  };
  localAi: {
    list(): Promise<LocalAiProgram[]>;
    create(templateId: LocalAiTemplateId): Promise<LocalAiCreateResult>;
    duplicate(id: string): Promise<LocalAiCreateResult>;
    save(program: LocalAiProgram): Promise<LocalAiProgram[]>;
    remove(id: string): Promise<LocalAiProgram[]>;
    detect(id: string): Promise<LocalAiDetectionResult>;
    run(id: string, prompt: string, runId: string): Promise<LocalAiStartResult>;
    cancel(runId: string): Promise<boolean>;
    onOutput(callback: (event: LocalAiOutputEvent) => void): () => void;
    onFinished(callback: (event: LocalAiFinishedEvent) => void): () => void;
  };
}

declare global {
  interface Window {
    api: AppApi;
  }
}
