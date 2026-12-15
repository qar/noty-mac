import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { AutomationService } from './automation-service';
import { getEventProjectChoices } from './automation-rules';
import type { AppNotification } from './notification-types';
import { ProcessingReportService } from './processing-report-service';
import { WorkflowService } from './workflow-service';
import type { CompleteWorkflowTaskInput, WorkflowDefinition, WorkflowRunInput } from './workflow-types';

export function registerWorkflowIpc(readChannelNotifications: (channelId: string) => Promise<AppNotification[]>): AutomationService {
  const service = new WorkflowService();
  const changed = (): void => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('workflow:updated');
    }
  };
  const automation = new AutomationService(service, path.join(app.getPath('userData'), 'automations'), changed);
  const reports = new ProcessingReportService(path.join(app.getPath('userData'), 'processing-report.json'));
  ipcMain.handle('automation:snapshot', () => automation.snapshot());
  ipcMain.handle('automation:save-rule', (_event, value) => automation.saveProjectRule(value));
  ipcMain.handle('automation:projects', async (_event, channelId: unknown) => {
    if (typeof channelId !== 'string' || !channelId) return [];
    return getEventProjectChoices(await readChannelNotifications(channelId));
  });
  ipcMain.handle('automation:select-repository', async () => {
    const result = await dialog.showOpenDialog({ title: '选择 Git 仓库', properties: ['openDirectory'] });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  ipcMain.handle('automation:open-directory', async () => {
    await fs.mkdir(automation.directory, { recursive: true });
    const error = await shell.openPath(automation.directory);
    if (error) throw new Error(error);
  });
  ipcMain.handle('automation:retry', (_event, id: string) => automation.retry(id));
  ipcMain.handle('automation:processing-report', () => reports.collect(service.snapshot().runs));
  ipcMain.handle('workflow:snapshot', () => service.snapshot());
  ipcMain.handle('workflow:save', (_event, value: WorkflowDefinition) => {
    const result = service.saveDefinition(value); changed(); return result;
  });
  ipcMain.handle('workflow:create-run', async (_event, id: string, input: WorkflowRunInput) => {
    const result = await service.createRun(id, input); changed(); return result;
  });
  ipcMain.handle('workflow:complete-task', (_event, runId: string, taskId: string, input: CompleteWorkflowTaskInput) => {
    const result = service.complete(runId, taskId, input); changed(); return result;
  });
  ipcMain.handle('workflow:skip-task', (_event, runId: string, taskId: string, reason: string) => {
    const result = service.skip(runId, taskId, reason); changed(); return result;
  });
  ipcMain.handle('workflow:execute-task', async (event, runId: string, taskId: string) => {
    const result = await service.execute(runId, taskId, event.sender); changed(); return result;
  });
  ipcMain.handle('workflow:live-output', (_event, runId: string, taskId: string) => service.liveOutput(runId, taskId));
  ipcMain.handle('workflow:cancel-task', (_event, runId: string, taskId: string) =>
    service.cancel(runId, taskId)
  );
  ipcMain.handle('workflow:cleanup-run', async (_event, runId: string) => {
    try { return await service.cleanup(runId); }
    finally { changed(); automation.wake(); }
  });
  return automation;
}
