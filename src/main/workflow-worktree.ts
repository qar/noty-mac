import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { WorkflowExecutionContext, WorkflowRepository, WorkflowRunInput } from './workflow-types';

const execFileAsync = promisify(execFile);

export async function verifyWorkflowBase(repository: string, baseBranch: string, signal?: AbortSignal): Promise<void> {
  await execFileAsync('git', ['-C', repository, 'rev-parse', '--verify', '--end-of-options', `${baseBranch}^{commit}`], { signal });
}

export async function createWorkflowContexts(input: {
  repositories: WorkflowRepository[];
  runInput: WorkflowRunInput;
  workflowName: string;
  runId: string;
  rootDirectory: string;
  reuseExisting?: boolean;
  signal?: AbortSignal;
  branchNamespace?: string;
}): Promise<WorkflowExecutionContext[]> {
  const root = path.resolve(input.rootDirectory);
  await fs.mkdir(root, { recursive: true });
  const contexts: WorkflowExecutionContext[] = [];
  try {
    for (const repository of input.repositories) {
      const baseBranch = input.runInput.baseBranches?.[repository.alias] ?? repository.baseBranch;
      const slug = safeSlug(`${input.workflowName}-${input.runInput.title}-${repository.alias}`);
      const directory = path.join(root, `${slug}-${input.runId.slice(0, 8)}`);
      const relative = path.relative(root, directory);
      if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('worktree 路径越界');
      const branch = `${input.branchNamespace ?? 'noty'}/${slug}-${input.runId.slice(0, 8)}`;
      const context = { repositoryAlias: repository.alias, projectId: repository.projectId, baseBranch, branch, directory };
      if (!input.reuseExisting || !await hasWorkflowContext(context, input.signal)) {
        const options = { signal: input.signal };
        await verifyWorkflowBase(repository.projectId, baseBranch, input.signal);
        await execFileAsync('git', ['-C', repository.projectId, 'worktree', 'add', '-b', branch, directory, baseBranch], options);
      }
      contexts.push(context);
    }
    return contexts;
  } catch (error) {
    if (!input.reuseExisting) await rollbackWorkflowContexts(contexts);
    throw error;
  }
}

export async function hasWorkflowContext(context: WorkflowExecutionContext, signal?: AbortSignal): Promise<boolean> {
  const directory = await fs.realpath(context.directory).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!directory) return false;
  const { stdout } = await execFileAsync('git', ['-C', context.projectId, 'worktree', 'list', '--porcelain', '-z'], { signal });
  return stdout.split('\0\0').some(record => {
    const lines = record.split('\0');
    return (lines[0] === `worktree ${directory}` || lines[0] === `worktree ${context.directory}`)
      && lines.includes(`branch refs/heads/${context.branch}`) && !lines.some(line => line.startsWith('prunable'));
  });
}

export async function restoreWorkflowContexts(contexts: WorkflowExecutionContext[], signal: AbortSignal): Promise<WorkflowExecutionContext[]> {
  for (const context of contexts) {
    if (!await hasWorkflowContext(context, signal)) {
      await execFileAsync('git', ['-C', context.projectId, 'worktree', 'add', '--', context.directory, context.branch], { signal });
    }
  }
  return contexts;
}

export async function removeCleanWorkflowContexts(contexts: WorkflowExecutionContext[]): Promise<void> {
  for (const context of contexts) {
    const { stdout } = await execFileAsync('git', ['-C', context.directory, 'status', '--porcelain']);
    if (stdout.trim()) throw new Error(`${context.repositoryAlias} 的 worktree 有未提交修改`);
  }
  for (const context of contexts) {
    await execFileAsync('git', ['-C', context.projectId, 'worktree', 'remove', context.directory]);
  }
}

async function rollbackWorkflowContexts(contexts: WorkflowExecutionContext[]): Promise<void> {
  for (const context of [...contexts].reverse()) {
    try { await execFileAsync('git', ['-C', context.projectId, 'worktree', 'remove', '--force', context.directory]); } catch { /* best effort */ }
    try { await execFileAsync('git', ['-C', context.projectId, 'branch', '-D', context.branch]); } catch { /* branch was created only for this failed run */ }
  }
}

function safeSlug(value: string): string {
  return value.normalize('NFKD').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'workflow';
}
