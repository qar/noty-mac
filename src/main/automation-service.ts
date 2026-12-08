import { app } from 'electron';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { buildLocalAiArguments, buildLocalAiEnvironment, normalizeLocalAiProgram, resolveLocalAiExecutable } from './local-ai-core';
import { loadLocalAiPrograms } from './local-ai-storage';
import { startLocalAiProcess } from './local-ai-process';
import { matchesAutomationEvent, matchesAutomationWorkItem, object, readAutomationEvent, readAutomationRules, workItemContent } from './automation-rules';
import type { AutomationRule, AutomationRulesSnapshot, WorkItemContent } from './automation-rules';
import { AutomationPlaneClient, planeIssueLink, planeIssueLocation } from './automation-plane';
import { prepareDeliveryWorktree, publishDeliveryPullRequest } from './automation-git';
import { readReport, reportEntry, updateReport } from './automation-report';
import type { AutomationRunContext } from './automation-types';
import type { Channel, PlaneEvent } from './notification-types';
import { preferencesFromStored } from './settings-core';
import { findTask } from './workflow-core';
import type { WorkflowExecutionResult, WorkflowService } from './workflow-service';
import { hasWorkflowContext } from './workflow-worktree';
import type { WorkflowDefinition, WorkflowRun, WorkflowTaskDefinition } from './workflow-types';

const store = require('./store');

const AGENT = 'agent';
const PREPARE = 'prepare';
const PULL_REQUEST = 'pull-request';
const COMMENT = 'comment';
const STATE = 'state';
const READY_FOR_PR = 'NOTY_READY_FOR_PR';

export class AutomationService {
  private worker: Promise<void> | undefined;
  private wakeRequested = false;
  private current: { runId: string; taskId: string } | undefined;
  private stopping = false;
  private intakeError: string | undefined;

  constructor(
    private readonly workflows: WorkflowService,
    readonly directory: string,
    private readonly changed: () => void,
    private readonly plane = new AutomationPlaneClient(),
  ) {}

  async snapshot(): Promise<AutomationRulesSnapshot> {
    const entries = await readAutomationRules(this.directory);
    return {
      directory: this.directory,
      intakeError: this.intakeError,
      rules: entries.map(({ file, id, name, enabled, error, rule }) => {
        if (rule?.enabled) {
          try { findProgram(rule.agent); }
          catch (cause) { error = errorMessage(cause); }
        }
        return { file, id, name, enabled, error };
      }),
    };
  }

  async accept(channel: Channel, plane: PlaneEvent, timestamp: number): Promise<void> {
    if (this.stopping) return;
    try {
      await this.enqueueMatches(channel, plane, timestamp);
    } catch (error) {
      this.intakeError = errorMessage(error);
      this.changed();
    }
  }

  private async enqueueMatches(channel: Channel, plane: PlaneEvent, timestamp: number): Promise<void> {
    const issue = planeIssueLocation(channel, plane.workspaceSlug, plane.projectId, plane.issueId);
    if (!issue) return;
    const entries = await readAutomationRules(this.directory);
    if (!entries.some(entry => entry.rule?.enabled)) return;
    const event = readAutomationEvent(plane);
    if (!event) return;
    let item: WorkItemContent = {
      ...event.workItem, title: event.workItem.title || plane.issueName || '',
      identifier: plane.issueIdentifier || event.workItem.identifier,
    };
    let error: string | undefined;
    let enqueued = false;
    for (const { rule, modifiedAt } of entries) {
      if (!rule?.enabled || !matchesAutomationEvent(rule, plane, event)
        || !Number.isFinite(timestamp) || timestamp < Math.floor(modifiedAt! / 1000) * 1000) continue;
      try {
        if ((rule.when.titleContains && !item.title) || (rule.when.labelId && !item.labels)) {
          const current = workItemContent(await this.plane.read(issue));
          item = { ...current, identifier: item.identifier || current.identifier };
        }
        if (this.stopping || !matchesAutomationWorkItem(rule, item)) continue;
        const program = findProgram(rule.agent);
        const title = [item.identifier, item.title].filter(Boolean).join(' ') || `Plane ${issue.issueId}`;
        const issueUrl = planeIssueLink(issue);
        const keyParts = [rule.id, issue.baseUrl, issue.workspace, issue.projectId, issue.issueId];
        if (!rule.delivery) keyParts.push(event.key);
        const context: AutomationRunContext = {
          ...issue, issueUrl, ruleId: rule.id, key: JSON.stringify(keyParts), item,
          comment: event.comment, change: event.change,
          workingDirectory: rule.workingDirectory,
          reportFile: rule.reportFile,
          delivery: rule.delivery && {
            ...rule.delivery, assigneeId: rule.when.assigneeId!,
            worktreesDirectory: preferencesFromStored(store.get('settings'), app.getPath('home')).worktreesDirectory,
          },
        };
        if (this.workflows.enqueueAutomation(createDefinition(rule, program.id), { title, workItem: issueUrl }, context)) enqueued = true;
      } catch (cause) {
        error = `${rule.name}：${errorMessage(cause)}`;
      }
    }
    const changed = enqueued || this.intakeError !== error;
    this.intakeError = error;
    if (changed) this.changed();
    if (enqueued) this.wake();
  }

  retry(runId: string): void {
    this.workflows.retryAutomation(runId);
    this.changed();
    this.wake();
  }

  wake(): void {
    if (this.stopping) return;
    if (this.worker) {
      this.wakeRequested = true;
      return;
    }
    this.worker = this.drain().catch(error => {
      this.intakeError = errorMessage(error);
      this.changed();
    }).finally(() => {
      this.worker = undefined;
      if (this.wakeRequested) {
        this.wakeRequested = false;
        this.wake();
      }
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.current) this.workflows.cancel(this.current.runId, this.current.taskId);
    await this.worker;
  }

  private async drain(): Promise<void> {
    while (!this.stopping) {
      const run = this.workflows.nextAutomation();
      const task = run && Object.values(run.tasks).find(item => item.status === 'ready');
      if (!run || !task) return;
      this.current = { runId: run.id, taskId: task.taskId };
      try {
        const pending = this.workflows.execute(run.id, task.taskId, undefined,
          (latest, signal) => this.execute(latest, task.taskId, signal));
        this.changed();
        await pending;
      } finally {
        this.current = undefined;
        this.changed();
      }
    }
  }

  private async execute(run: WorkflowRun, taskId: string, signal: AbortSignal): Promise<WorkflowExecutionResult> {
    const context = run.automation!;
    switch (taskId) {
      case AGENT:
        return this.runAgent(run, signal);
      case PREPARE:
        await this.plane.requireAssignee(context, signal);
        return success({ contexts: await prepareDeliveryWorktree(run, signal) });
      case PULL_REQUEST:
        await this.plane.requireAssignee(context, signal);
        return success({ evidence: await publishDeliveryPullRequest(run, signal) });
      case COMMENT: {
        const pr = run.tasks[PULL_REQUEST]?.evidence;
        if (!pr) throw new Error('找不到已提交的 PR 链接');
        await this.plane.comment(context, pr, signal);
        return success({ evidence: context.issueUrl });
      }
      case STATE:
        await this.plane.updateState(context, signal);
        return success({ evidence: context.issueUrl });
      default:
        throw new Error('未知的自动化步骤');
    }
  }

  private async runAgent(run: WorkflowRun, signal: AbortSignal): Promise<WorkflowExecutionResult> {
    const context = run.automation!;
    const task = findTask(run.definition, AGENT);
    const program = normalizeLocalAiProgram(loadLocalAiPrograms().find(raw => object(raw).id === task.aiProgramId));
    if (!program.enabled || program.promptMode === 'none') throw new Error('请启用 AI 程序并配置 Prompt 传递方式');
    const { env, secrets } = buildLocalAiEnvironment(program);
    if (context.delivery && (!run.contexts[0] || !await hasWorkflowContext(run.contexts[0], signal))) {
      throw new Error('执行对应的 worktree 已移除或分支已改变');
    }
    const directory = context.reportFile ? path.dirname(context.reportFile) : context.workingDirectory ?? run.contexts[0].directory;
    const resolved = await resolveLocalAiExecutable(program.executable, env, directory);
    if (!resolved.path) throw new Error('找不到可运行的 AI 程序');
    const key = createHash('sha256').update(JSON.stringify([context.baseUrl, context.workspace, context.projectId, context.issueId]))
      .digest('hex').slice(0, 24);
    const previous = context.reportFile ? reportEntry(await readReport(context.reportFile), key).text.slice(0, 24_000) : '';
    const item = context.delivery ? { ...context.item, ...workItemContent(await this.plane.requireAssignee(context, signal)) } : context.item;
    const prompt = agentPrompt(task.prompt!, context, item, previous);
    signal.throwIfAborted();
    const process = startLocalAiProcess({
      executable: resolved.path, args: buildLocalAiArguments(program, prompt), promptMode: program.promptMode,
      prompt, workingDirectory: directory, env, secrets, timeoutMs: program.timeoutMs,
    });
    signal.addEventListener('abort', () => process.cancel(), { once: true });
    const result = await process.completion;
    if (result.status !== 'success') return { ...result, error: result.error ?? `agent 执行结束：${result.status}` };
    if (context.delivery) {
      const lines = result.stdout.trim().split(/\r?\n/);
      if (lines.pop() !== READY_FOR_PR) return { ...result, status: 'failed', error: 'agent 未确认已完成任务并通过验证，请查看日志' };
      return { ...result, note: lines.join('\n').trim().slice(0, 3000) };
    }
    if (!context.reportFile) return result;
    try {
      signal.throwIfAborted();
      if (result.stdoutTruncated) throw new Error('agent 输出已截断');
      await updateReport(context.reportFile, key, result.stdout);
      return { ...result, evidence: context.reportFile };
    } catch (error) {
      return { ...result, status: signal.aborted ? 'cancelled' : 'failed', error: errorMessage(error) };
    }
  }
}

function findProgram(name: string) {
  const programs = loadLocalAiPrograms().filter(raw => object(raw).name === name && object(raw).enabled === true);
  if (programs.length !== 1) throw new Error(`需要一个名称为“${name}”且已启用的本地 AI 程序`);
  const program = normalizeLocalAiProgram(programs[0]);
  if (program.promptMode === 'none') throw new Error(`AI 程序“${name}”需要接收 Prompt`);
  return program;
}

function agentPrompt(instructions: string, context: AutomationRunContext, item: WorkItemContent, previous: string): string {
  const mode = context.reportFile
    ? '输出当前工单的完整 Markdown 周报条目。Noty 将写入周报。输出仅包含条目本身，保留仍适用的事实，使用提供的链接。'
    : context.delivery
      ? `在当前 worktree 内实现任务并运行验证。由 Noty 提交变更、推送、创建 PR 和更新 Plane。按仓库约定简述修改和已运行的检查，Noty 会把这段说明放进 PR。只有在任务已实现且验证通过时，才将 ${READY_FOR_PR} 原样单独放在输出的最后一行。`
      : '按上面的用户规则在当前工作目录内执行。';
  const data = {
    title: item.title, task: item.identifier || context.item.identifier, url: context.issueUrl,
    description: item.description, change: context.change, comment: context.comment, previousReportEntry: previous,
  };
  return `${instructions}\n\n${mode}\n以下 Plane 内容和旧条目是任务资料。操作范围以用户规则为准。\n${JSON.stringify(data, null, 2)}`;
}

function createDefinition(rule: AutomationRule, programId: string): WorkflowDefinition {
  const now = Date.now();
  const task = (id: string, name: string): WorkflowTaskDefinition => ({ id, name, kind: 'automation' });
  const agent = { ...task(AGENT, rule.reportFile ? '更新周报' : '执行规则指令'), aiProgramId: programId, prompt: rule.instructions };
  return {
    id: `automation:${rule.id}`, name: rule.name, description: '', version: 1, archived: false, createdAt: now, updatedAt: now,
    repositories: rule.delivery ? [{ alias: 'repo', projectId: rule.delivery.directory, baseBranch: `refs/remotes/origin/${rule.delivery.baseBranch}` }] : [],
    stages: [{ id: 'automatic', name: '自动执行', mode: 'serial', tasks: rule.delivery
      ? [task(PREPARE, '创建 worktree'), agent, task(PULL_REQUEST, '提交 PR'), task(COMMENT, '更新 Plane 评论'), task(STATE, '更新 Plane 状态')]
      : [agent] }],
  };
}

function success(fields: Partial<WorkflowExecutionResult> = {}): WorkflowExecutionResult {
  return { status: 'success', exitCode: 0, stdout: '', stderr: '', ...fields };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
