import { planeIssueDetails, safeWebUrl } from './notification-core';
import type { Channel, PlaneEvent } from './notification-types';

export function migratePlaneCredentials(channels: Channel[], legacy: { baseUrl?: string; workspaceSlug?: string; apiKeyEnc?: string } = {}): Channel[] {
  const base = safeWebUrl(legacy.baseUrl)?.replace(/\/+$/, '');
  return channels.map(channel => channel.type === 'plane' && channel.encryptedPlaneApiKey === undefined
    && base && safeWebUrl(channel.planeBaseUrl)?.replace(/\/+$/, '') === base
    && channel.planeWorkspaceSlug && channel.planeWorkspaceSlug === legacy.workspaceSlug && legacy.apiKeyEnc
    ? { ...channel, encryptedPlaneApiKey: legacy.apiKeyEnc } : channel);
}

export class PlaneDetailsClient {
  private projects = new Map<string, Promise<unknown>>();
  private users = new Map<string, { key: string; result: Promise<string>; retryAfter: number }>();

  constructor(private fetchImpl: typeof fetch = fetch) {}

  private async readJson(url: string, apiKey: string, timeout = 10000): Promise<unknown> {
    const response = await this.fetchImpl(url, {
      headers: { 'X-API-Key': apiKey }, redirect: 'error', signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Plane HTTP ${response.status}`);
    }
    return response.json();
  }

  currentUserId(channel: Channel, apiKey: string): Promise<string> {
    const base = safeWebUrl(channel.planeBaseUrl)?.replace(/\/+$/, '');
    if (!base || !apiKey) return Promise.resolve('');
    const key = JSON.stringify([base, apiKey]);
    const cached = this.users.get(channel.id);
    if (cached?.key === key && Date.now() < cached.retryAfter) return cached.result;

    const entry = { key, retryAfter: Infinity, result: this.readJson(`${base}/api/v1/users/me/`, apiKey, 4000)
      .then(user => {
        if (user && typeof user === 'object' && 'id' in user && typeof user.id === 'string' && user.id.trim()) {
          return user.id.trim();
        }
        throw new Error('Missing Plane user ID');
      }).catch(() => {
        entry.retryAfter = Date.now() + 60000;
        return '';
      }) };
    this.users.set(channel.id, entry);
    return entry.result;
  }

  async read(channel: Channel, plane: PlaneEvent, apiKey: string): Promise<{ issueIdentifier?: string; issueName?: string }> {
    const base = safeWebUrl(channel.planeBaseUrl)?.replace(/\/+$/, '');
    const workspace = channel.planeWorkspaceSlug || plane.workspaceSlug;
    if (!base || !workspace || !plane.projectId || !plane.issueId || !apiKey) return {};
    if (channel.planeWorkspaceSlug && channel.planeWorkspaceSlug !== plane.workspaceSlug) return {};
    const projectPath = `${base}/api/v1/workspaces/${encodeURIComponent(workspace)}/projects/${encodeURIComponent(plane.projectId)}/`;
    const issue = await this.readJson(`${projectPath}issues/${encodeURIComponent(plane.issueId)}/`, apiKey);
    const embedded = planeIssueDetails(issue);
    if (embedded.issueIdentifier) return embedded;
    const key = JSON.stringify([channel.id, projectPath]);
    let project = this.projects.get(key);
    if (!project) {
      project = this.readJson(projectPath, apiKey).catch(error => { this.projects.delete(key); throw error; });
      this.projects.set(key, project);
    }
    // A missing project permission must not discard an available task name.
    return planeIssueDetails(issue, await project.catch(() => undefined));
  }
}
