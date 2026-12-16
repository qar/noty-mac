import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  ISSUE_WINDOW_NAME,
  PLANE_TASK_SESSION,
  itemFromTmuxWindow,
  itemFromWorkflowRun,
  mergeProcessingReport,
  type ProcessingReport,
  type ProcessingReportItem,
} from './processing-report';
import type { WorkflowRun } from './workflow-types';

const HISTORY_LIMIT = 40;

export class ProcessingReportService {
  constructor(private readonly historyFile: string) {}

  async collect(runs: WorkflowRun[]): Promise<ProcessingReport> {
    const fromRuns = runs.map((run) => itemFromWorkflowRun(run)).filter((item): item is ProcessingReportItem => Boolean(item));
    const fromTmux = await this.listTmuxItems();
    const history = await this.readHistory();
    const report = mergeProcessingReport([...fromRuns, ...fromTmux], history);
    await this.writeHistory(report.processed);
    return report;
  }

  private async listTmuxItems(): Promise<ProcessingReportItem[]> {
    if (process.env.NOTY_TEST_USER_DATA) return [];
    let listing = '';
    try {
      listing = await execTmux([
        'list-windows',
        '-t',
        PLANE_TASK_SESSION,
        '-F',
        '#{window_name}\t#{pane_id}\t#{pane_dead}\t#{pane_current_command}',
      ]);
    } catch {
      return [];
    }
    const items: ProcessingReportItem[] = [];
    for (const line of listing.split('\n')) {
      const [name, paneId, dead, command] = line.split('\t');
      if (!name || !paneId || !ISSUE_WINDOW_NAME.test(name)) continue;
      let capture = '';
      try {
        capture = await execTmux(['capture-pane', '-p', '-t', paneId, '-S', '-40']);
      } catch {
        capture = '';
      }
      const item = itemFromTmuxWindow({
        name,
        paneId,
        dead: dead === '1',
        command: command ?? '',
        capture,
      });
      if (item) items.push(item);
    }
    return items;
  }

  private async readHistory(): Promise<ProcessingReportItem[]> {
    try {
      const raw = JSON.parse(await fs.readFile(this.historyFile, 'utf8')) as { items?: ProcessingReportItem[] };
      return Array.isArray(raw.items) ? raw.items : [];
    } catch {
      return [];
    }
  }

  private async writeHistory(items: ProcessingReportItem[]): Promise<void> {
    const payload = JSON.stringify({ items: items.slice(0, HISTORY_LIMIT) }, null, 2);
    await fs.mkdir(path.dirname(this.historyFile), { recursive: true });
    await fs.writeFile(this.historyFile, payload);
  }
}

function execTmux(args: string[]): Promise<string> {
  const candidates = ['tmux', '/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux'];
  const env = { ...process.env, LANG: process.env.LANG || 'en_US.UTF-8' };
  return new Promise((resolve, reject) => {
    const run = (index: number): void => {
      if (index >= candidates.length) {
        reject(new Error('tmux_not_found'));
        return;
      }
      execFile(candidates[index], args, { timeout: 5000, env }, (error, stdout, stderr) => {
        if (!error) {
          resolve(stdout?.trim() || '');
          return;
        }
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          run(index + 1);
          return;
        }
        reject(new Error(stderr?.trim() || error.message));
      });
    };
    run(0);
  });
}
