import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { augmentExecutablePath } from './local-ai-core';
import { createWorkflowContexts, hasWorkflowContext } from './workflow-worktree';
import type { WorkflowExecutionContext, WorkflowRun } from './workflow-types';
import type { AutomationDelivery } from './automation-rules';
import { object } from './automation-rules';

const execFileAsync = promisify(execFile);

async function command(program: 'git' | 'gh', args: string[], cwd: string, signal: AbortSignal): Promise<string> {
  try {
    const result = await execFileAsync(program, args, {
      cwd, signal, timeout: 120_000, maxBuffer: 512 * 1024,
      env: { ...process.env, PATH: augmentExecutablePath(process.env.PATH), GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' },
    });
    return result.stdout.trim();
  } catch (error) {
    signal.throwIfAborted();
    const details = error as { code?: string; stderr?: string; killed?: boolean };
    if (details.code === 'ENOENT') throw new Error(`找不到 ${program}`);
    if (details.killed) throw new Error(`${program} ${args[0]} 超时`);
    throw new Error(`${program} ${args[0]} 失败${details.stderr ? `：${details.stderr.trim().slice(0, 1500)}` : ''}`);
  }
}

function githubRepository(remote: string): string {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(remote);
  return match?.[1]?.toLowerCase() ?? '';
}

async function verifyRemote(directory: string, delivery: AutomationDelivery, signal: AbortSignal): Promise<void> {
  const [fetchUrl, pushUrl] = await Promise.all([
    command('git', ['remote', 'get-url', 'origin'], directory, signal),
    command('git', ['remote', 'get-url', '--push', 'origin'], directory, signal),
  ]);
  const target = delivery.githubRepository.toLowerCase();
  if (githubRepository(fetchUrl) !== target || githubRepository(pushUrl) !== target) {
    throw new Error('仓库 origin 的读取或推送地址与 delivery.githubRepository 不符');
  }
}

export async function prepareDeliveryWorktree(run: WorkflowRun, issue: PlaneAutomationRunContext, signal: AbortSignal): Promise<WorkflowExecutionContext[]> {
  const delivery = issue.delivery!;
  await verifyRemote(delivery.directory, delivery, signal);
  const branch = delivery.baseBranch;
  await command('git', ['fetch', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], delivery.directory, signal);
  return createWorkflowContexts({
    repositories: run.definition.repositories,
    runInput: run.input,
    workflowName: run.definition.name,
    runId: run.id,
    rootDirectory: delivery.worktreesDirectory,
    reuseExisting: true,
    signal,
    branchNamespace: 'feat',
  });
}

function validatedPullRequest(value: unknown, repository: string): string {
  if (typeof value !== 'string') throw new Error('GitHub 未返回 PR 链接');
  const url = new URL(value);
  const match = /^\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/.exec(url.pathname);
  if (url.origin !== 'https://github.com' || url.username || url.password || url.search || url.hash
    || match?.[1].toLowerCase() !== repository.toLowerCase()) throw new Error('GitHub 返回的 PR 链接与目标仓库不符');
  return url.href;
}

export async function publishDeliveryPullRequest(run: WorkflowRun, issue: PlaneAutomationRunContext, signal: AbortSignal): Promise<string> {
  const delivery = issue.delivery!;
  const context = run.contexts[0];
  if (!context || !await hasWorkflowContext(context, signal)) throw new Error('执行对应的 worktree 已移除或分支已改变');
  await verifyRemote(context.directory, delivery, signal);
  const cwd = context.directory;
  const branch = context.branch;
  const repo = `github.com/${delivery.githubRepository}`;
  const results: unknown = JSON.parse(await command('gh', [
    'pr', 'list', '--repo', repo, '--head', branch, '--state', 'all', '--json', 'url,state,headRefName,baseRefName,isCrossRepository',
  ], cwd, signal));
  if (!Array.isArray(results)) throw new Error('GitHub 返回了无法识别的 PR 列表');
  const existing = results.map(object).find(pr => pr.headRefName === branch && pr.isCrossRepository === false);
  if (existing) {
    if (existing.baseRefName !== delivery.baseBranch || existing.state === 'CLOSED') throw new Error('同一分支已有关闭的 PR 或目标分支不符的 PR');
    return validatedPullRequest(existing.url, delivery.githubRepository);
  }
  const head = await command('git', ['symbolic-ref', '--short', 'HEAD'], cwd, signal);
  if (head !== branch) throw new Error('worktree 当前分支与执行记录不符');
  const status = await command('git', ['status', '--porcelain'], cwd, signal);
  if (status) {
    await command('git', ['add', '--all'], cwd, signal);
    await command('git', ['commit', '-m', 'chore: implement Plane work item', '-m', `Plane: ${issue.issueUrl}`], cwd, signal);
  }
  const count = await command('git', ['rev-list', '--count', `refs/remotes/origin/${delivery.baseBranch}..HEAD`], cwd, signal);
  if (!(Number(count) > 0)) throw new Error('worktree 没有可用于 PR 的代码变更');
  await command('git', ['push', 'origin', `HEAD:refs/heads/${branch}`], cwd, signal);
  const title = Array.from(run.input.title.replace(/\s+/g, ' ')).slice(0, 250).join('');
  const body = [`Plane: ${issue.issueUrl}`, run.tasks.agent.note].filter(Boolean).join('\n\n');
  const url = await command('gh', [
    'pr', 'create', '--repo', repo, '--base', delivery.baseBranch, '--head', branch,
    '--title', title, '--body', body,
  ], cwd, signal);
  return validatedPullRequest(url, delivery.githubRepository);
}
import type { PlaneAutomationRunContext } from './automation-types';
