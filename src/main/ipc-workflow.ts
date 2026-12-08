import { app, BrowserWindow, ipcMain, shell } from 'electron';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { AutomationService } from './automation-service';
import { WorkflowService } from './workflow-service';
import type { CompleteWorkflowTaskInput, WorkflowDefinition, WorkflowRunInput } from './workflow-types';

export function registerWorkflowIpc(): AutomationService {
  const service = new WorkflowService();
  const changed = (): void => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send('workflow:updated');
    }
  };
  const automation = new AutomationService(service, path.join(app.getPath('userData'), 'automations'), changed);
  ipcMain.handle('automation:snapshot', () => automation.snapshot());
  ipcMain.handle('automation:open-directory', async () => {
    await fs.mkdir(automation.directory, { recursive: true });
    const error = await shell.openPath(automation.directory);
    if (error) throw new Error(error);
  });
  ipcMain.handle('automation:retry', (_event, id: string) => automation.retry(id));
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
  ipcMain.handle('workflow:cancel-task', (_event, runId: string, taskId: string) =>
    service.cancel(runId, taskId)
  );
  ipcMain.handle('workflow:cleanup-run', async (_event, runId: string) => {
    const result = await service.cleanup(runId); changed(); return result;
  });
  return automation;
}
