import { safeStorage } from 'electron';
import type { Channel } from './notification-types';
import type { PlaneAutomationRunContext } from './automation-types';
import { object, uuid, workItemContent } from './automation-rules';
import { safeWebUrl } from './notification-core';
import { PlaneDetailsClient } from './plane-details';

const store = require('./store');

export function planeAutomationBaseUrl(channel: Channel): string | undefined {
  return safeWebUrl(channel.planeBaseUrl)?.replace(/\/+$/, '');
}

export type PlaneIssueLocation = Pick<PlaneAutomationRunContext, 'channelId' | 'baseUrl' | 'workspace' | 'projectId' | 'issueId'>;

export function planeIssueLocation(channel: Channel, workspace: string, projectId: string, issueId: string): PlaneIssueLocation | null {
  const baseUrl = planeAutomationBaseUrl(channel);
  if (!baseUrl || !/^[\w-]+$/.test(workspace) || (channel.planeWorkspaceSlug && channel.planeWorkspaceSlug !== workspace)
    || !uuid(projectId) || !uuid(issueId)) return null;
  return { channelId: channel.id, baseUrl, workspace, projectId: uuid(projectId), issueId: uuid(issueId) };
}

export function planeIssueLink(issue: PlaneIssueLocation): string {
  return `${issue.baseUrl}/${issue.workspace}/projects/${issue.projectId}/issues/${issue.issueId}`;
}

export class AutomationPlaneClient {
  private readonly details: PlaneDetailsClient;

  constructor(
    private readonly channels: () => Channel[] = () => store.get('channels'),
    private readonly decrypt: (value: string) => string = value => safeStorage.decryptString(Buffer.from(value, 'base64')),
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.details = new PlaneDetailsClient(fetchImpl);
  }

  async isOwnEvent(issue: PlaneIssueLocation, actor: string | undefined): Promise<boolean> {
    const actorId = uuid(actor);
    if (!actorId) return false;
    try {
      const channel = this.channelFor(issue);
      const key = this.apiKey(channel);
      return uuid(await this.details.currentUserId(channel, key)) === actorId;
    } catch {
      return false;
    }
  }

  async read(issue: PlaneIssueLocation, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const data = object(await this.request(issue, '', { signal }));
    if (uuid(data.id) !== issue.issueId) throw new Error('Plane API 返回了其他任务');
    return data;
  }

  async requireAssignee(issue: PlaneAutomationRunContext, signal: AbortSignal): Promise<Record<string, unknown>> {
    const data = await this.read(issue, signal);
    if (!workItemContent(data).assignees?.includes(issue.delivery!.assigneeId)) {
      throw new Error('Plane 任务当前未分配给规则指定的账号');
    }
    return data;
  }

  async comment(issue: PlaneAutomationRunContext, pr: string, signal: AbortSignal): Promise<void> {
    await this.requireAssignee(issue, signal);
    const message = `Noty 已提交 PR：${pr}`;
    let query = '?per_page=100';
    const cursors = new Set<string>();
    while (true) {
      const raw = await this.request(issue, `comments/${query}`, { signal });
      const page = object(raw);
      const items = Array.isArray(raw) ? raw : page.results;
      if (!Array.isArray(items)) throw new Error('Plane API 返回了无法识别的评论列表');
      if (items.some(item => object(item).comment_stripped === message
        || object(item).comment_html === `<p>Noty 已提交 PR：<a href="${pr}">${pr}</a></p>`)) return;
      if (!page.next_page_results) break;
      const cursor = page.next_cursor;
      if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) throw new Error('Plane API 评论分页无效');
      cursors.add(cursor);
      query = `?per_page=100&cursor=${encodeURIComponent(cursor)}`;
    }
    await this.request(issue, 'comments/', {
      method: 'POST',
      body: JSON.stringify({ comment_html: `<p>Noty 已提交 PR：<a href="${pr}">${pr}</a></p>` }),
      signal,
    });
  }

  async updateState(issue: PlaneAutomationRunContext, signal: AbortSignal): Promise<void> {
    const current = await this.requireAssignee(issue, signal);
    const target = issue.delivery!.stateId;
    if ((uuid(current.state) || uuid(object(current.state).id)) === target) return;
    await this.request(issue, '', { method: 'PATCH', body: JSON.stringify({ state: target }), signal });
  }

  private channelFor(issue: PlaneIssueLocation): Channel {
    const channel = this.channels().find(item => item.id === issue.channelId && item.type === 'plane');
    if (!channel || planeAutomationBaseUrl(channel) !== issue.baseUrl
      || (channel.planeWorkspaceSlug && channel.planeWorkspaceSlug !== issue.workspace)) {
      throw new Error('Plane 通知来源已移除或地址已改动');
    }
    return channel;
  }

  private apiKey(channel: Channel): string {
    if (!channel.encryptedPlaneApiKey) throw new Error('请为 Plane 通知来源设置 API 密钥');
    try {
      return this.decrypt(channel.encryptedPlaneApiKey);
    } catch {
      throw new Error('无法读取 Plane API 密钥，请在通知设置中重新填写');
    }
  }

  private async request(issue: PlaneIssueLocation, suffix: string, options: RequestInit): Promise<unknown> {
    const key = this.apiKey(this.channelFor(issue));
    const url = `${issue.baseUrl}/api/v1/workspaces/${issue.workspace}/projects/${issue.projectId}/issues/${issue.issueId}/${suffix}`;
    const timeout = AbortSignal.timeout(15_000);
    // Electron 28's Node runtime lacks AbortSignal.any.
    const controller = new AbortController();
    const abort = () => controller.abort();
    options.signal?.throwIfAborted();
    options.signal?.addEventListener('abort', abort, { once: true });
    timeout.addEventListener('abort', abort, { once: true });
    try {
      const response = await this.fetchImpl(url, {
        ...options,
        signal: controller.signal,
        redirect: 'error',
        headers: { 'X-API-Key': key, ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Plane API ${options.method ?? 'GET'} 返回 HTTP ${response.status}`);
      }
      if (options.method) {
        await response.body?.cancel();
        return null;
      }
      return await response.json();
    } finally {
      options.signal?.removeEventListener('abort', abort);
      timeout.removeEventListener('abort', abort);
    }
  }
}
