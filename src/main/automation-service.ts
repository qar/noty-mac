import { app } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { buildLocalAiArguments, buildLocalAiEnvironment, normalizeLocalAiProgram, resolveLocalAiExecutable, resolveLocalAiWorkingDirectory } from './local-ai-core';
import { loadLocalAiPrograms } from './local-ai-storage';
import { startLocalAiProcess, type LocalAiProcessOutput } from './local-ai-process';
import { matchesAutomationEvent, matchesAutomationWorkItem, matchesNtfyProject, ntfyProject, object, parseAutomationRule, projectRuleMarkdown, readAutomationEvent, readAutomationRules, ruleRevision, uuid, workItemContent } from './automation-rules';
import type { AutomationRule, AutomationRulesSnapshot, ProjectEventDraft, ProjectEventRule, WorkItemContent } from './automation-rules';
import { AutomationPlaneClient, planeIssueLink, planeIssueLocation } from './automation-plane';
import { prepareDeliveryWorktree, publishDeliveryPullRequest } from './automation-git';
import { readReport, reportEntry, updateReport } from './automation-report';
import type { AutomationRunContext, PlaneProjectEvent } from './automation-types';
import type { AppNotification, Channel, PlaneEvent } from './notification-types';
import { preferencesFromStored } from './settings-core';
import { findTask } from './workflow-core';
import type { WorkflowExecutionResult, WorkflowService } from './workflow-service';
import { createWorkflowContexts, hasWorkflowContext, restoreWorkflowContexts, verifyWorkflowBase } from './workflow-worktree';
import type { WorkflowDefinition, WorkflowRun, WorkflowTaskDefinition } from './workflow-types';

const store = require('./store');

const AGENT = 'agent';
const PREPARE = 'prepare';
const PULL_REQUEST = 'pull-request';
const COMMENT = 'comment';
const STATE = 'state';
const READY_FOR_PR = 'NOTY_READY_FOR_PR';
const PLANE_EVENTS_PER_ATTEMPT = 8;

export class AutomationService {
  private worker: Promise<void> | undefined;
  private wakeRequested = false;
  private current: { runId: string; taskId: string } | undefined;
  private stopping = false;
  private intakeError: string | undefined;
  private writing: Promise<void> = Promise.resolve();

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
      rules: entries.map(({ file, id, name, enabled, error, rule, projectRule, revision }) => {
        if (rule?.enabled) {
          try { findProgram(rule.agent, rule.source ? rule.agentId : undefined); }
          catch (cause) { error = errorMessage(cause); }
        }
        return { file, id, name, enabled, error, projectRule, revision };
      }),
    };
  }

  saveProjectRule(draft: ProjectEventDraft): Promise<void> {
    const save = this.writing.then(() => this.writeProjectRule(draft));
    this.writing = save.catch(() => {});
    return save;
  }

  private async writeProjectRule(draft: ProjectEventDraft): Promise<void> {
    const channel = (store.get('channels') as Channel[]).find(candidate => candidate.id === draft?.channelId && candidate.transport !== 'local');
    if (!channel) throw new Error('请先选择通知来源');
    if (typeof draft.agentId !== 'string' || !draft.agentId) throw new Error('请选择本地 AI 程序');
    if (typeof draft.instructions !== 'string') throw new Error('提示词无效');
    const program = findProgram('', draft.agentId);
    const id = draft.id ?? randomUUID();
    const source = channel.type === 'plane' ? 'plane' : 'ntfy';
    const markdown = projectRuleMarkdown(draft, id, source, program.name);
    const rule = parseAutomationRule(markdown) as ProjectEventRule;
    if (rule.args) normalizeLocalAiProgram({ ...program, args: rule.args });
    if (rule.enabled && rule.repository) {
      try { await verifyWorkflowBase(rule.repository, rule.baseBranch ?? 'HEAD'); }
      catch { throw new Error('所选目录需要是含有指定基线提交的 Git 仓库'); }
    }

    const existing = draft.id ? (await readAutomationRules(this.directory)).find(entry => entry.projectRule?.id === draft.id) : undefined;
    if (draft.id && (!existing || existing.revision !== draft.revision)) {
      throw new Error('规则文件已改动，请重新打开规则');
    }
    await fs.mkdir(this.directory, { recursive: true });
    const file = path.join(this.directory, existing?.file ?? `${id}.md`);
    const temporary = path.join(this.directory, `.${randomUUID()}.tmp`);
    try {
      await fs.writeFile(temporary, markdown, { mode: 0o600, flag: 'wx' });
      if (existing && ruleRevision(await fs.readFile(file, 'utf8')) !== existing.revision) {
        throw new Error('规则文件已改动，请重新打开规则');
      }
      await fs.rename(temporary, file);
    } finally {
      await fs.rm(temporary, { force: true });
    }
    this.changed();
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
      if (!rule?.enabled || !afterRuleSave(timestamp, modifiedAt)) continue;
      if (rule.source) {
        if (rule.source !== 'plane' || rule.channelId !== channel.id || rule.project !== uuid(plane.projectId)
          || (rule.events.length && !rule.events.includes(event.kind))) continue;
      } else if (!matchesAutomationEvent(rule, plane, event)) continue;
      try {
        const needsDetails = !rule.source && ((rule.when.titleContains && !item.title) || (rule.when.labelId && !item.labels));
        if (needsDetails || (rule.source === 'plane' && !item.title && channel.encryptedPlaneApiKey)) {
          const data = await this.plane.read(issue).catch(error => {
            if (needsDetails) throw error;
            return undefined;
          });
          if (data) {
            const current = workItemContent(data);
            item = { ...current, identifier: item.identifier || current.identifier };
          }
        }
        if (this.stopping || (!rule.source && !matchesAutomationWorkItem(rule, item))) continue;
        const program = findProgram(rule.agent, rule.source ? rule.agentId : undefined);
        const delivery = rule.source ? undefined : rule.delivery;
        const title = [item.identifier, item.title].filter(Boolean).join(' ') || `Plane ${issue.issueId}`;
        const issueUrl = planeIssueLink(issue);
        const keyParts = [rule.id, issue.baseUrl, issue.workspace, issue.projectId, issue.issueId];
        if (!rule.source && !delivery) keyParts.push(event.key);
        const context: AutomationRunContext = {
          ...issue, issueUrl, ruleId: rule.id, key: JSON.stringify(keyParts), item,
          comment: event.comment, change: event.change,
          args: rule.source ? rule.args : undefined,
          projectEvents: rule.source === 'plane' ? {
            pending: [{ key: event.key, kind: event.kind, timestamp, comment: event.comment, change: event.change }],
            receivedKeys: [event.key],
          } : undefined,
          worktreesDirectory: rule.source && rule.repository ? worktreesDirectory() : undefined,
          workingDirectory: rule.source ? undefined : rule.workingDirectory,
          reportFile: rule.source ? undefined : rule.reportFile,
          delivery: delivery && !rule.source ? {
            ...delivery, assigneeId: rule.when.assigneeId!,
            worktreesDirectory: worktreesDirectory(),
          } : undefined,
        };
        if (this.workflows.enqueueAutomation(createDefinition(rule, program.id), { title, workItem: issueUrl }, context)) enqueued = true;
      } catch (cause) {
        error = `${rule.name}：${errorMessage(cause)}`;
      }
    }
    this.finishIntake(enqueued, error);
  }

  async acceptNtfy(channel: Channel, notification: AppNotification): Promise<void> {
    if (this.stopping || channel.transport === 'local') return;
    let error: string | undefined;
    let enqueued = false;
    try {
      const entries = await readAutomationRules(this.directory);
      for (const { rule, modifiedAt } of entries) {
        if (this.stopping || rule?.source !== 'ntfy' || !rule.enabled || rule.channelId !== channel.id
          || !afterRuleSave(notification.timestamp, modifiedAt) || !matchesNtfyProject(rule.project, notification)) continue;
        try {
          const program = findProgram(rule.agent, rule.agentId);
          const event = notification.ntfyId || ruleRevision(JSON.stringify([notification.timestamp, notification.title, notification.message]));
          const context: AutomationRunContext = {
            source: 'ntfy', ruleId: rule.id, channelId: channel.id, key: JSON.stringify([rule.id, channel.id, event]),
            project: ntfyProject(notification) || rule.project, title: notification.title.slice(0, 500),
            message: notification.message.slice(0, 16_000), args: rule.args,
            worktreesDirectory: rule.repository ? worktreesDirectory() : undefined,
          };
          const title = context.title.trim() || context.project;
          if (this.workflows.enqueueAutomation(createDefinition(rule, program.id), { title }, context)) enqueued = true;
        } catch (cause) {
          error = `${rule.name}：${errorMessage(cause)}`;
        }
      }
    } catch (cause) {
      error = errorMessage(cause);
    }
    this.finishIntake(enqueued, error);
  }

  private finishIntake(enqueued: boolean, error: string | undefined): void {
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

  activeRunCount(): number {
    return this.workflows.snapshot().runs.filter(run => run.automation && isActiveAutomationRun(run)).length;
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
          (latest, signal, onOutput) => this.execute(latest, task.taskId, signal, onOutput));
        this.changed();
        await pending;
      } finally {
        this.current = undefined;
        this.changed();
      }
    }
  }

  private async execute(
    run: WorkflowRun, taskId: string, signal: AbortSignal, onOutput: (output: LocalAiProcessOutput) => void,
  ): Promise<WorkflowExecutionResult> {
    const context = run.automation!;
    switch (taskId) {
      case AGENT:
        return this.runAgent(run, signal, onOutput);
      case PREPARE:
        if (context.source !== 'ntfy' && context.delivery) {
          await this.plane.requireAssignee(context, signal);
          return success({ contexts: await prepareDeliveryWorktree(run, context, signal) });
        }
        if (context.source !== 'ntfy' && context.projectEvents?.cleanedContexts) {
          return success({ contexts: await restoreWorkflowContexts(context.projectEvents.cleanedContexts, signal) });
        }
        if (!context.worktreesDirectory) throw new Error('规则缺少 worktree 目录');
        return success({ contexts: await createWorkflowContexts({
          repositories: run.definition.repositories, runInput: run.input, workflowName: run.definition.name,
          runId: run.id, rootDirectory: context.worktreesDirectory, reuseExisting: true, branchNamespace: 'feat', signal,
        }) });
      case PULL_REQUEST:
        if (context.source === 'ntfy') throw new Error('执行缺少 Plane 工单');
        await this.plane.requireAssignee(context, signal);
        return success({ evidence: await publishDeliveryPullRequest(run, context, signal) });
      case COMMENT: {
        if (context.source === 'ntfy') throw new Error('执行缺少 Plane 工单');
        const pr = run.tasks[PULL_REQUEST]?.evidence;
        if (!pr) throw new Error('找不到已提交的 PR 链接');
        await this.plane.comment(context, pr, signal);
        return success({ evidence: context.issueUrl });
      }
      case STATE:
        if (context.source === 'ntfy') throw new Error('执行缺少 Plane 工单');
        await this.plane.updateState(context, signal);
        return success({ evidence: context.issueUrl });
      default:
        throw new Error('未知的自动化步骤');
    }
  }

  private async runAgent(
    run: WorkflowRun, signal: AbortSignal, onOutput: (output: LocalAiProcessOutput) => void,
  ): Promise<WorkflowExecutionResult> {
    const context = run.automation!;
    const task = findTask(run.definition, AGENT);
    const saved = loadLocalAiPrograms().find(raw => object(raw).id === task.aiProgramId);
    const program = normalizeLocalAiProgram(context.args ? { ...object(saved), args: context.args } : saved);
    if (!program.enabled || program.promptMode === 'none') throw new Error('请启用 AI 程序并配置 Prompt 传递方式');
    const { env, secrets } = buildLocalAiEnvironment(program);
    const plane = context.source === 'ntfy' ? undefined : context;
    if (run.definition.repositories.length && (!run.contexts[0] || !await hasWorkflowContext(run.contexts[0], signal))) {
      throw new Error('执行对应的 worktree 已移除或分支已改变');
    }
    const report = plane?.reportFile;
    const directory = report ? path.dirname(report) : plane?.workingDirectory ?? run.contexts[0]?.directory ?? resolveLocalAiWorkingDirectory(program);
    const resolved = await resolveLocalAiExecutable(program.executable, env, directory);
    if (!resolved.path) throw new Error('找不到可运行的 AI 程序');
    const key = plane && report ? createHash('sha256').update(JSON.stringify([plane.baseUrl, plane.workspace, plane.projectId, plane.issueId]))
      .digest('hex').slice(0, 24)
      : '';
    const previous = report ? reportEntry(await readReport(report), key).text.slice(0, 24_000) : '';
    const item = plane?.delivery ? { ...plane.item, ...workItemContent(await this.plane.requireAssignee(plane, signal)) } : plane?.item;
    const events = plane?.projectEvents?.pending.slice(0, PLANE_EVENTS_PER_ATTEMPT);
    const prompt = agentPrompt(task.prompt!, context, item, previous, events);
    signal.throwIfAborted();
    const process = startLocalAiProcess({
      executable: resolved.path, args: buildLocalAiArguments(program, prompt), promptMode: program.promptMode,
      prompt, workingDirectory: directory, env, secrets, timeoutMs: program.timeoutMs,
    }, onOutput);
    signal.addEventListener('abort', () => process.cancel(), { once: true });
    const result = await process.completion;
    if (result.status !== 'success') {
      const stderr = result.stderr.trim().slice(-3000);
      return {
        ...result,
        error: [result.error, stderr].filter(Boolean).join('\n') || `agent 执行结束：${result.status}`,
      };
    }
    if (plane?.delivery) {
      const lines = result.stdout.trim().split(/\r?\n/);
      if (lines.pop() !== READY_FOR_PR) return { ...result, status: 'failed', error: 'agent 未确认已完成任务并通过验证，请查看日志' };
      return { ...result, note: lines.join('\n').trim().slice(0, 3000) };
    }
    if (events) return { ...result, processedPlaneEventKeys: events.map(event => event.key) };
    if (!report) return result;
    try {
      signal.throwIfAborted();
      if (result.stdoutTruncated) throw new Error('agent 输出已截断');
      await updateReport(report, key, result.stdout);
      return { ...result, evidence: report };
    } catch (error) {
      return { ...result, status: signal.aborted ? 'cancelled' : 'failed', error: errorMessage(error) };
    }
  }
}

function findProgram(name: string, id?: string) {
  const programs = loadLocalAiPrograms().filter(raw => object(raw).enabled === true
    && (id ? object(raw).id === id : object(raw).name === name));
  if (programs.length !== 1) throw new Error(name ? `找不到名称为“${name}”的唯一启用程序` : '请选择一个已启用的本地 AI 程序');
  const program = normalizeLocalAiProgram(programs[0]);
  if (program.promptMode === 'none') throw new Error(`AI 程序“${name}”需要接收 Prompt`);
  return program;
}

function agentPrompt(
  instructions: string, context: AutomationRunContext, item: WorkItemContent | undefined,
  previous: string, events?: PlaneProjectEvent[],
): string {
  if (context.source === 'ntfy') {
    const { title, project, message } = context;
    return `${instructions}\n\n以下 ntfy 通知是任务资料。操作范围以用户规则为准。\n${JSON.stringify({ title, project, message }, null, 2)}`;
  }
  item ??= context.item;
  const mode = context.reportFile
    ? '输出当前工单的完整 Markdown 周报条目。Noty 将写入周报。输出仅包含条目本身，保留仍适用的事实，使用提供的链接。'
    : context.delivery
      ? `在当前 worktree 内实现任务并运行验证。由 Noty 提交变更、推送、创建 PR 和更新 Plane。按仓库约定简述修改和已运行的检查，Noty 会把这段说明放进 PR。只有在任务已实现且验证通过时，才将 ${READY_FOR_PR} 原样单独放在输出的最后一行。`
      : '按上面的用户规则在当前工作目录内执行。';
  const data = {
    title: item.title, task: item.identifier || context.item.identifier, url: context.issueUrl,
    description: item.description ?? '',
    ...(events
      ? { events: events.map(({ kind, timestamp, change, comment }) => ({ kind, timestamp, change, comment })) }
      : { change: context.change, comment: context.comment, previousReportEntry: previous }),
  };
  const material = context.reportFile ? 'Plane 内容和旧条目' : 'Plane 工单和事件内容';
  return `${instructions}\n\n${mode}\n以下${material}是任务资料。操作范围以用户规则为准。\n${JSON.stringify(data, null, 2)}`;
}

function createDefinition(rule: AutomationRule | ProjectEventRule, programId: string): WorkflowDefinition {
  const now = Date.now();
  const task = (id: string, name: string): WorkflowTaskDefinition => ({ id, name, kind: 'automation' });
  const delivery = rule.source ? undefined : rule.delivery;
  const agent = { ...task(AGENT, !rule.source && rule.reportFile ? '更新周报' : '执行规则指令'), aiProgramId: programId, prompt: rule.instructions };
  const repositories = delivery
    ? [{ alias: 'repo', projectId: delivery.directory, baseBranch: `refs/remotes/origin/${delivery.baseBranch}` }]
    : rule.source && rule.repository ? [{ alias: 'repo', projectId: rule.repository, baseBranch: rule.baseBranch ?? 'HEAD' }] : [];
  const tasks = repositories.length ? [task(PREPARE, '创建 worktree'), agent] : [agent];
  if (delivery) tasks.push(task(PULL_REQUEST, '提交 PR'), task(COMMENT, '更新 Plane 评论'), task(STATE, '更新 Plane 状态'));
  return {
    id: `automation:${rule.id}`, name: rule.name, description: '', version: 1, archived: false, createdAt: now, updatedAt: now,
    repositories,
    stages: [{ id: 'automatic', name: '自动执行', mode: 'serial', tasks }],
  };
}

function afterRuleSave(timestamp: number, modifiedAt: number | undefined): boolean {
  return Number.isFinite(timestamp) && modifiedAt !== undefined && timestamp >= Math.floor(modifiedAt / 1000) * 1000;
}

function worktreesDirectory(): string {
  return preferencesFromStored(store.get('settings'), app.getPath('home')).worktreesDirectory;
}

function success(fields: Partial<WorkflowExecutionResult> = {}): WorkflowExecutionResult {
  return { status: 'success', exitCode: 0, stdout: '', stderr: '', ...fields };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isActiveAutomationRun(run: WorkflowRun): boolean {
  return run.status === 'active'
    && Object.values(run.tasks).every(task => !['failed', 'interrupted'].includes(task.status));
}
