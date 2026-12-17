import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { convert } from 'html-to-text';
import type { AppNotification, PlaneEvent } from './notification-types';

const { load, dump, JSON_SCHEMA } = require('js-yaml');
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const EVENTS = ['issue.created', 'issue.updated', 'issue.commented', 'issue.assigned'] as const;
const MAX_RULE_BYTES = 64 * 1024;

export type AutomationEvent = typeof EVENTS[number];
export type ProjectPlaneEvent = Exclude<AutomationEvent, 'issue.assigned'>;

export interface EventRuleIdentity {
  id: string;
  name: string;
  enabled: boolean;
  agent: string;
  instructions: string;
}

export interface AutomationDelivery {
  directory: string;
  githubRepository: string;
  baseBranch: string;
  stateId: string;
}

export interface AutomationRule extends EventRuleIdentity {
  source?: undefined;
  when: {
    workspace: string;
    projectId: string;
    events: AutomationEvent[];
    labelId?: string;
    titleContains?: string;
    assigneeId?: string;
  };
  workingDirectory?: string;
  reportFile?: string;
  delivery?: AutomationDelivery;
}

export interface ProjectEventRule extends EventRuleIdentity {
  source: 'plane' | 'ntfy';
  channelId: string;
  project: string;
  events: ProjectPlaneEvent[];
  agentId?: string;
  repository?: string;
  baseBranch?: string;
  args?: string[];
}

export interface ProjectEventDraft {
  id?: string;
  revision?: string;
  name: string;
  enabled: boolean;
  channelId: string;
  project: string;
  events: ProjectPlaneEvent[];
  agentId: string;
  repository: string;
  baseBranch?: string;
  args?: string[];
  instructions: string;
}

export interface EventProjectChoice {
  project: string;
  label: string;
}

export interface AutomationRuleStatus {
  file: string;
  id?: string;
  name?: string;
  enabled?: boolean;
  error?: string;
  projectRule?: ProjectEventRule;
  revision?: string;
}

export interface AutomationRulesSnapshot {
  directory: string;
  rules: AutomationRuleStatus[];
  intakeError?: string;
}

export interface LoadedAutomationRule extends AutomationRuleStatus {
  rule?: AutomationRule | ProjectEventRule;
  modifiedAt?: number;
}

export interface WorkItemContent {
  title: string;
  description?: string;
  identifier: string;
  assignees?: string[];
  labels?: string[];
}

export interface AutomationPlaneEvent {
  kind: Exclude<AutomationEvent, 'issue.assigned'>;
  key: string;
  additions: string[];
  workItem: WorkItemContent;
  comment: string;
  change: string;
}

export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

export function uuid(value: unknown): string {
  if (typeof value !== 'string' || !UUID.test(value)) return '';
  return value.toLowerCase();
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function field(value: unknown, name: string, pattern?: RegExp): string {
  const result = text(value);
  if (!result || result.includes('\0') || (pattern && !pattern.test(result))) {
    throw new Error(`字段 ${name} 无效或为空`);
  }
  return result;
}

function fields(value: unknown, name: string, allowed: string[]): Record<string, unknown> {
  if (object(value) !== value) throw new Error(`${name} 必须是字段对象`);
  const result = object(value);
  const unknown = Object.keys(result).find(key => !allowed.includes(key));
  if (unknown) throw new Error(`${name} 包含未知字段 ${unknown}`);
  return result;
}

function absolutePath(value: unknown, name: string): string {
  const result = field(value, name);
  if (!path.isAbsolute(result)) throw new Error(`${name} 必须是绝对路径`);
  return path.normalize(result);
}

export function parseAutomationRule(source: string): AutomationRule | ProjectEventRule {
  const parts = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(source);
  if (!parts) throw new Error('Markdown 文件需要以 --- 包围的 YAML 文件头');
  const config = fields(load(parts[1], { schema: JSON_SCHEMA }), '文件头', [
    'id', 'name', 'enabled', 'agent', 'when', 'workingDirectory', 'reportFile', 'delivery', 'agentId', 'repository', 'baseBranch', 'args',
  ]);
  if (typeof config.enabled !== 'boolean') throw new Error('enabled 必须是 true 或 false');
  const identity = {
    id: field(config.id, 'id', /^[a-z0-9][a-z0-9-]{0,63}$/),
    name: field(config.name, '规则名称', /^[^\r\n]{1,80}$/),
    enabled: config.enabled,
    agent: field(config.agent, '本地 AI 程序', /^[^\r\n]{1,80}$/),
    instructions: field(parts[2], '提示词'),
  };
  if (object(config.when).source !== undefined) return parseProjectRule(identity, config);
  if (['agentId', 'repository', 'baseBranch', 'args'].some(key => config[key] !== undefined)) {
    throw new Error('项目事件规则需要指定 when.source');
  }
  const when = fields(config.when, 'when', ['workspace', 'projectId', 'events', 'labelId', 'titleContains', 'assigneeId']);
  const events = when.events;
  if (!Array.isArray(events) || !events.length || !events.every(event => (EVENTS as readonly unknown[]).includes(event))) {
    throw new Error(`when.events 必须包含以下事件之一：${EVENTS.join('、')}`);
  }
  const assigneeId = when.assigneeId === undefined ? undefined : field(when.assigneeId, 'when.assigneeId', UUID).toLowerCase();
  if (events.includes('issue.assigned') && !assigneeId) throw new Error('issue.assigned 需要 when.assigneeId');
  if (when.assigneeId !== undefined && !events.includes('issue.assigned')) {
    throw new Error('when.assigneeId 需要 issue.assigned 事件');
  }
  const choices = [config.workingDirectory, config.reportFile, config.delivery].filter(value => value !== undefined);
  if (choices.length !== 1) throw new Error('请选择 workingDirectory、reportFile 或 delivery 中的一项');
  const rule: AutomationRule = {
    ...identity,
    when: {
      workspace: field(when.workspace, 'when.workspace', /^[\w-]+$/),
      projectId: field(when.projectId, 'when.projectId', UUID).toLowerCase(),
      events: [...new Set(events)],
      labelId: when.labelId === undefined ? undefined : field(when.labelId, 'when.labelId', UUID).toLowerCase(),
      titleContains: when.titleContains === undefined ? undefined : field(when.titleContains, 'when.titleContains'),
      assigneeId,
    },
  };
  if (config.workingDirectory !== undefined) rule.workingDirectory = absolutePath(config.workingDirectory, 'workingDirectory');
  if (config.reportFile !== undefined) {
    rule.reportFile = absolutePath(config.reportFile, 'reportFile');
    if (path.extname(rule.reportFile).toLowerCase() !== '.md') throw new Error('reportFile 必须指向 Markdown 文件');
  }
  if (config.delivery !== undefined) {
    if (rule.when.events.length !== 1 || rule.when.events[0] !== 'issue.assigned') {
      throw new Error('delivery 仅接受 issue.assigned 事件');
    }
    const delivery = fields(config.delivery, 'delivery', ['directory', 'githubRepository', 'baseBranch', 'stateId']);
    const baseBranch = field(delivery.baseBranch, 'delivery.baseBranch', /^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,127}$/);
    if (baseBranch.includes('..') || baseBranch.includes('//') || baseBranch.endsWith('/') || baseBranch.endsWith('.lock')) {
      throw new Error('delivery.baseBranch 必须是 Git 分支名称');
    }
    rule.delivery = {
      directory: absolutePath(delivery.directory, 'delivery.directory'),
      githubRepository: field(delivery.githubRepository, 'delivery.githubRepository', /^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/),
      baseBranch,
      stateId: field(delivery.stateId, 'delivery.stateId', UUID).toLowerCase(),
    };
  }
  return rule;
}

function parseProjectRule(identity: EventRuleIdentity, config: Record<string, unknown>): ProjectEventRule {
  const when = fields(config.when, 'when', ['source', 'channelId', 'project', 'events']);
  const source = when.source;
  if (source !== 'plane' && source !== 'ntfy') throw new Error('请选择 Plane 或 ntfy 来源');
  if (['workingDirectory', 'reportFile', 'delivery'].some(key => config[key] !== undefined)) {
    throw new Error('项目事件规则通过 repository 指定仓库');
  }
  const events = when.events ?? [];
  if (!Array.isArray(events) || !events.every(event => EVENTS.slice(0, 3).includes(event)) || (source === 'ntfy' && events.length)) {
    throw new Error('工单事件筛选无效');
  }
  const args = config.args;
  if (args !== undefined && (!Array.isArray(args) || args.length > 64
    || !args.every(arg => typeof arg === 'string' && arg.length <= 4096 && !/[\0\r\n]/.test(arg)))) {
    throw new Error('运行参数最多 64 项，每行填写一项参数');
  }
  const repository = config.repository === undefined ? undefined : absolutePath(config.repository, 'Git 仓库');
  const baseBranch = config.baseBranch === undefined ? undefined : field(config.baseBranch, '基线分支', /^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,127}$/);
  if (baseBranch && !repository) throw new Error('请先选择 Git 仓库');
  const project = field(when.project, source === 'plane' ? 'Plane 项目 ID' : '项目名称', source === 'plane' ? UUID : /^[^\r\n]{1,160}$/);
  return {
    ...identity, source, channelId: field(when.channelId, '通知来源'), project: source === 'plane' ? project.toLowerCase() : project,
    events: [...new Set(events)] as ProjectPlaneEvent[],
    agentId: config.agentId === undefined ? undefined : field(config.agentId, 'AI 程序 ID'),
    repository, baseBranch, args,
  };
}

export function projectRuleMarkdown(draft: ProjectEventDraft, id: string, source: ProjectEventRule['source'], agent: string): string {
  const header = dump({
    id, name: draft.name, enabled: draft.enabled, agent, agentId: draft.agentId,
    when: { source, channelId: draft.channelId, project: draft.project, events: source === 'plane' ? draft.events : undefined },
    repository: draft.repository || undefined, baseBranch: draft.repository ? draft.baseBranch : undefined, args: draft.args,
  }, { schema: JSON_SCHEMA, noRefs: true, lineWidth: -1 });
  const markdown = `---\n${header}---\n${draft.instructions ?? ''}\n`;
  if (Buffer.byteLength(markdown) > MAX_RULE_BYTES) throw new Error('规则文件不得超过 64 KB');
  return markdown;
}

export function ruleRevision(markdown: string): string {
  return createHash('sha256').update(markdown).digest('hex');
}

export async function readAutomationRules(directory: string): Promise<LoadedAutomationRule[]> {
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const loaded = await Promise.all(entries
    .filter(entry => entry.isFile() && /\.md$/i.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(async (entry): Promise<LoadedAutomationRule> => {
      const file = path.join(directory, entry.name);
      let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
      try {
        handle = await fs.open(file, 'r');
        const stat = await handle.stat();
        if (stat.size > MAX_RULE_BYTES) throw new Error('规则文件不得超过 64 KB');
        const markdown = await handle.readFile('utf8');
        const rule = parseAutomationRule(markdown);
        return {
          file: entry.name, id: rule.id, name: rule.name, enabled: rule.enabled, rule, modifiedAt: stat.mtimeMs,
          ...(rule.source ? { projectRule: rule, revision: ruleRevision(markdown) } : {}),
        };
      } catch (error) {
        return { file: entry.name, error: error instanceof Error ? error.message : String(error) };
      } finally {
        await handle?.close();
      }
    }));
  const counts = new Map<string, number>();
  for (const { id } of loaded) if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  return loaded.map(entry => entry.id && (counts.get(entry.id) ?? 0) > 1
    ? { file: entry.file, id: entry.id, name: entry.name, error: `规则 ID 重复：${entry.id}` }
    : entry);
}

export function ntfyProject(notification: AppNotification): string {
  return text(notification.metadata?.project?.name) || text(notification.metadata?.tmux?.sourceProject);
}

export function matchesNtfyProject(project: string, notification: AppNotification): boolean {
  const name = ntfyProject(notification);
  const query = project.toLowerCase();
  return name ? name.toLowerCase() === query : `${notification.title}\n${notification.message}`.toLowerCase().includes(query);
}

export function getEventProjectChoices(notifications: AppNotification[]): EventProjectChoice[] {
  const choices = new Map<string, string>();
  for (const notification of notifications) {
    const plane = notification.metadata?.plane;
    if (!plane) {
      const project = ntfyProject(notification);
      if (project) choices.set(project, project);
      continue;
    }
    const project = uuid(plane.projectId);
    if (!project) continue;
    let projectName = '';
    try {
      const data = object(object(JSON.parse(plane.rawPayload)).data);
      const details = object(data.project ?? object(data.issue).project);
      projectName = text(details.name) || text(details.identifier);
    } catch { /* The normalized project ID can still be used. */ }
    const label = projectName || plane.issueIdentifier?.replace(/-\d+$/, '');
    if (!choices.has(project) || label) choices.set(project, label || notification.title);
  }
  return [...choices].map(([project, label]) => ({ project, label })).sort((a, b) => a.label.localeCompare(b.label));
}

export function memberIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map(item => uuid(item) || uuid(object(item).id)).filter(Boolean);
}

export function workItemContent(value: unknown): WorkItemContent {
  const item = object(value);
  return {
    title: text(item.name).slice(0, 300),
    ...('description_stripped' in item || 'description_html' in item
      ? { description: (text(item.description_stripped) || plainText(item.description_html)).slice(0, 16_000) } : {}),
    identifier: text(item.identifier).slice(0, 100),
    assignees: memberIds(item.assignee_ids ?? item.assignees),
    labels: memberIds(item.label_ids ?? item.labels),
  };
}

function plainText(html: unknown): string {
  return typeof html === 'string' ? convert(html.slice(0, 64_000), { wordwrap: false }) : '';
}

export function readAutomationEvent(plane: PlaneEvent): AutomationPlaneEvent | null {
  if (plane.parseError || plane.attachment?.status === 'error' || !uuid(plane.issueId) || !uuid(plane.projectId)) return null;
  const create = plane.action === 'create' || plane.action === 'created';
  const update = plane.action === 'update' || plane.action === 'updated';
  let kind: AutomationPlaneEvent['kind'];
  if (plane.event === 'issue' && create) kind = 'issue.created';
  else if (plane.event === 'issue' && update) kind = 'issue.updated';
  else if (plane.event === 'issue_comment' && create) kind = 'issue.commented';
  else return null;
  const payload = object(JSON.parse(plane.rawPayload));
  const data = object(payload.data);
  const activity = object(payload.activity);
  const workItem = workItemContent(plane.event === 'issue' ? data : data.issue);
  const additions = kind === 'issue.created' ? workItem.assignees ?? []
    : plane.field === 'assignees' ? addedAssignees(activity) : [];
  return {
    kind,
    key: plane.deliveryId || createHash('sha256').update(plane.rawPayload).digest('hex'),
    additions,
    workItem,
    comment: kind === 'issue.commented' ? (text(data.comment_stripped) || plainText(data.comment_html)).slice(0, 6000) : '',
    change: [text(activity.field), text(activity.comment), text(activity.new_value)].filter(Boolean).join(' · ').slice(0, 1500),
  };
}

function addedAssignees(activity: Record<string, unknown>): string[] {
  const after = uuid(activity.new_identifier);
  if (after && after !== uuid(activity.old_identifier)) return [after];
  const beforeIds = memberIds(activity.old_value);
  const afterIds = memberIds(activity.new_value);
  return beforeIds && afterIds ? afterIds.filter(id => !beforeIds.includes(id)) : [];
}

export function matchesAutomationEvent(rule: AutomationRule, plane: PlaneEvent, event: AutomationPlaneEvent): boolean {
  const { when } = rule;
  if (when.projectId !== uuid(plane.projectId) || when.workspace !== plane.workspaceSlug) return false;
  return when.events.includes(event.kind)
    || (when.events.includes('issue.assigned') && !!when.assigneeId && event.additions.includes(when.assigneeId));
}

export function matchesAutomationWorkItem(rule: AutomationRule, item: WorkItemContent): boolean {
  const { labelId, titleContains } = rule.when;
  return (!labelId || item.labels?.includes(labelId) === true)
    && (!titleContains || item.title.toLowerCase().includes(titleContains.toLowerCase()));
}
