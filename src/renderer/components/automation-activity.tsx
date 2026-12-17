import { useEffect, useState } from 'react';
import { Activity, Clock3, FolderOpen, ListTodo } from 'lucide-react';
import type { WorkflowRun } from '../../main/workflow-types';

export function automationRunIsActive(run: WorkflowRun): boolean {
  return Boolean(run.automation && run.status === 'active'
    && Object.values(run.tasks).every(task => !['failed', 'interrupted'].includes(task.status)));
}

export function AutomationActivity({ runs, onSelectRun }: { runs: WorkflowRun[]; onSelectRun(runId: string): void }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const listedRuns = runs.filter(run => run.automation && run.status === 'active');
  const activeRuns = listedRuns.filter(automationRunIsActive);
  const completedRuns = runs.filter(run => run.automation && run.status !== 'active');
  const summary = activeRuns.length
    ? '正在处理 ' + activeRuns.length + ' 个工单'
    : listedRuns.length ? '有未完成的执行' : '当前没有正在处理的工单';

  return <section className="automation-activity" aria-labelledby="automation-activity-title">
    <div className="automation-activity-header">
      <div><h2 id="automation-activity-title">活跃任务</h2><p>{summary}</p></div>
      <small>{completedRuns.length} 条历史执行</small>
    </div>
    {listedRuns.length ? <div className="automation-activity-list">{listedRuns.map(run => {
      const task = currentAutomationTask(run);
      const pending = run.automation?.source === 'ntfy' ? undefined : run.automation?.projectEvents?.pending.length;
      const context = run.contexts[0];
      return <button type="button" className="automation-activity-item" key={run.id} onClick={() => onSelectRun(run.id)}>
        <span className="workflow-status is-running" aria-hidden="true" />
        <span className="automation-activity-main">
          <strong>{run.input.title}</strong>
          <small>{run.definition.name} · {task.label}</small>
        </span>
        <span className="automation-activity-meta">
          <span><Clock3 />已运行 {formatDuration(now - run.createdAt)}</span>
          {context ? <span><FolderOpen />{context.directory}</span> : null}
          {pending !== undefined ? <span><ListTodo />事件批次 {pending} 条</span> : null}
        </span>
        <Activity aria-hidden="true" />
      </button>;
    })}</div> : null}
  </section>;
}

function currentAutomationTask(run: WorkflowRun): { label: string } {
  const tasks = run.definition.stages.flatMap(stage => stage.tasks);
  const running = tasks.find(task => run.tasks[task.id]?.status === 'running');
  if (running) return { label: running.name + ' · 运行中' };
  const ready = tasks.find(task => run.tasks[task.id]?.status === 'ready');
  if (ready) return { label: ready.name + ' · 等待执行' };
  const failed = tasks.find(task => run.tasks[task.id]?.status === 'failed');
  if (failed) return { label: failed.name + ' · 失败' };
  return { label: '等待后续事件' };
}

function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (seconds < 60) return seconds + ' 秒';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + ' 分钟';
  return Math.floor(minutes / 60) + ' 小时 ' + (minutes % 60) + ' 分钟';
}
