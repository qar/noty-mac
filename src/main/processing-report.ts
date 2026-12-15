import type { AutomationRunContext } from './automation-types';
import type { WorkflowRun } from './workflow-types';

export const PROCESSING_REPORT_SUMMARY_LIMIT = 100;
export const PLANE_TASK_SESSION = 'plane-task-resolver';
export const ISSUE_WINDOW_NAME = /^[A-Z][A-Z0-9]{1,9}-\d+$/;

export type ProcessingReportPhase = 'processing' | 'processed';

export interface ProcessingReportItem {
  id: string;
  key: string;
  title: string;
  phase: ProcessingReportPhase;
  statusLabel: string;
  summary: string;
  issueUrl?: string;
  paneId?: string;
  runId?: string;
  updatedAt: number;
}

export interface ProcessingReport {
  processing: ProcessingReportItem[];
  processed: ProcessingReportItem[];
}

export function clipSummary(text: string, limit = PROCESSING_REPORT_SUMMARY_LIMIT): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  const chars = [...compact];
  if (chars.length <= limit) return compact;
  return chars.slice(0, limit).join('').trimEnd();
}

export function extractIssueKey(value: string): string {
  const match = value.trim().match(/\b([A-Z][A-Z0-9]{1,9}-\d+)\b/);
  return match ? match[1] : '';
}

export function summarizeCapture(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => {
    if (!line) return false;
    if (/^[╭╮╯╰│─┌┐┘└━┃]+$/.test(line)) return false;
    if (/^Shift\+Tab|^Ctrl\+|xAI \(Grok\)|always-approve|^[⠙⠹⠸⠼⠴⠦⠧⠇⠏⠋✓✗•]/.test(line)) return false;
    if (/^Connection failed|^Retrying|^Waiting for response/.test(line)) return false;
    if (/^❯$/.test(line)) return false;
    return true;
  });
  const picked = lines.slice(-3).join(' ');
  return clipSummary(picked);
}

export function classifyTmuxCapture(command: string, dead: boolean, text: string): ProcessingReportPhase {
  if (dead) return 'processed';
  if (/Connection failed|Retrying|Thinking|Waiting for response|Preparing |Writing |Exploring|Explored/.test(text)) {
    return 'processing';
  }
  if (/Worked for|PR #|【问题原因】|已评论|已完成|重新跑。/.test(text)) return 'processed';
  if (/grok/i.test(command)) return 'processing';
  return 'processed';
}

export function itemFromWorkflowRun(run: WorkflowRun, liveText = ''): ProcessingReportItem | null {
  if (!run.automation) return null;
  const automation = run.automation;
  const key = issueKeyFromAutomation(automation) || extractIssueKey(run.input.title);
  if (!key) return null;
  const title = issueTitleFromAutomation(automation) || run.input.title;
  const tasks = Object.values(run.tasks);
  const running = tasks.some((task) => task.status === 'running');
  const failed = tasks.some((task) => task.status === 'failed');
  const interrupted = tasks.some((task) => task.status === 'interrupted');
  const phase: ProcessingReportPhase =
    running || (run.status === 'active' && !failed && !interrupted) ? 'processing' : 'processed';
  const note = tasks.map((task) => task.note).filter(Boolean).at(-1) ?? '';
  const evidence = tasks.map((task) => task.evidence).filter(Boolean).at(-1) ?? '';
  const error = tasks.flatMap((task) => task.attempts.map((attempt) => attempt.error)).filter(Boolean).at(-1) ?? '';
  const summary = clipSummary(liveText || note || error || evidence || (running ? '正在处理工单' : '已处理工单'));
  return {
    id: run.id,
    key,
    title,
    phase,
    statusLabel: statusLabel(run, running, failed, interrupted),
    summary,
    issueUrl: 'issueUrl' in automation ? automation.issueUrl : undefined,
    runId: run.id,
    updatedAt: run.updatedAt,
  };
}

export function itemFromTmuxWindow(window: {
  name: string;
  paneId: string;
  dead: boolean;
  command: string;
  capture: string;
  updatedAt?: number;
}): ProcessingReportItem | null {
  if (!ISSUE_WINDOW_NAME.test(window.name)) return null;
  const summary = summarizeCapture(window.capture) || (window.dead ? '会话已结束' : '正在处理工单');
  const phase = classifyTmuxCapture(window.command, window.dead, window.capture);
  return {
    id: `tmux:${window.paneId}`,
    key: window.name,
    title: window.name,
    phase,
    statusLabel: window.dead ? '已结束' : phase === 'processing' ? '处理中' : '已处理',
    summary,
    paneId: window.paneId,
    updatedAt: window.updatedAt ?? Date.now(),
  };
}

export function mergeProcessingReport(
  items: ProcessingReportItem[],
  history: ProcessingReportItem[] = []
): ProcessingReport {
  const byKey = new Map<string, ProcessingReportItem>();
  const prefer = (next: ProcessingReportItem): void => {
    const current = byKey.get(next.key);
    if (!current) {
      byKey.set(next.key, next);
      return;
    }
    if (current.phase === 'processed' && next.phase === 'processing') {
      byKey.set(next.key, { ...next, title: next.title || current.title, issueUrl: next.issueUrl || current.issueUrl });
      return;
    }
    if (current.phase === 'processing' && next.phase === 'processed') return;
    if (next.updatedAt >= current.updatedAt) {
      byKey.set(next.key, {
        ...next,
        title: longerTitle(next.title, current.title),
        issueUrl: next.issueUrl || current.issueUrl,
        runId: next.runId || current.runId,
        paneId: next.paneId || current.paneId,
      });
    }
  };
  for (const item of items) prefer(item);
  const processingKeys = new Set(
    [...byKey.values()].filter((item) => item.phase === 'processing').map((item) => item.key)
  );
  for (const item of history) {
    if (processingKeys.has(item.key)) continue;
    prefer({ ...item, phase: 'processed' });
  }
  const all = [...byKey.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  return {
    processing: all.filter((item) => item.phase === 'processing'),
    processed: all.filter((item) => item.phase === 'processed').slice(0, 40),
  };
}

function issueKeyFromAutomation(automation: AutomationRunContext): string {
  if (automation.source === 'ntfy') return extractIssueKey(automation.title);
  return automation.item.identifier || extractIssueKey(automation.item.title);
}

function issueTitleFromAutomation(automation: AutomationRunContext): string {
  if (automation.source === 'ntfy') return automation.title;
  return automation.item.title;
}

function longerTitle(left: string, right: string): string {
  if (left === right) return left;
  if (ISSUE_WINDOW_NAME.test(left) && !ISSUE_WINDOW_NAME.test(right)) return right;
  if (ISSUE_WINDOW_NAME.test(right) && !ISSUE_WINDOW_NAME.test(left)) return left;
  return left.length >= right.length ? left : right;
}

function statusLabel(
  run: WorkflowRun,
  running: boolean,
  failed: boolean,
  interrupted: boolean
): string {
  if (failed) return '失败';
  if (interrupted) return '已中断';
  if (running) return '处理中';
  if (run.status === 'active') return '等待中';
  if (run.status === 'cancelled') return '已取消';
  return '已处理';
}
