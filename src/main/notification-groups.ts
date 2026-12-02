import type { AppNotification } from './notification-types';

interface GroupIdentity {
  key: string;
  anchored: boolean;
  aliases: string[];
  legacyPaneKey?: string;
}

export function notificationTmuxTarget(item: AppNotification): string | null {
  if (item.metadata?.tmux?.target) return item.metadata.tmux.target;
  const line = item.message?.split('\n').find(value => /^\s*(?:🖥\s*)?tmux\s*:/i.test(value));
  return line?.match(/^\s*(?:🖥\s*)?tmux\s*:\s*([A-Za-z0-9_.:%@+/-]+)\s*$/i)?.[1] ?? null;
}

function planeIdentity(item: AppNotification): GroupIdentity | null {
  const plane = item.metadata?.plane;
  if (!plane) return null;
  let route: RegExpMatchArray | null = null;
  let browse: RegExpMatchArray | null = null;
  let site = plane.baseUrl;
  if (plane.url) {
    try {
      const url = new URL(plane.url);
      route = url.pathname.match(/^(.*)\/([\w-]+)\/projects\/([^/]+)\/issues\/([^/]+)\/?$/);
      browse = url.pathname.match(/^(.*)\/browse\/([\w-]+-\d+)\/?$/);
      const workspaceSuffix = `/${plane.workspaceSlug}`;
      const browsePrefix = browse?.[1];
      const path = route?.[1] ?? (plane.workspaceSlug && browsePrefix?.endsWith(workspaceSuffix)
        ? browsePrefix.slice(0, -workspaceSuffix.length) : browsePrefix);
      if (!site && path !== undefined && ['http:', 'https:'].includes(url.protocol)) site = url.origin + path;
    } catch { /* Legacy records can have no usable link. */ }
  }
  const workspace = plane.workspaceSlug || route?.[2] || '';
  const scope = workspace && site ? ['site', site, workspace] : ['channel', item.channelId, workspace];
  const issueId = plane.issueId || route?.[4];
  const issueNumber = (plane.issueIdentifier || browse?.[2])?.trim().toUpperCase();
  const alias = issueNumber ? JSON.stringify(['plane', scope, 'number', issueNumber]) : '';
  if (issueId) return { key: JSON.stringify(['plane', scope, 'id', issueId.toLowerCase()]), anchored: true, aliases: alias ? [alias] : [] };
  return alias ? { key: alias, anchored: false, aliases: [alias] } : null;
}

function paneIdentity(item: AppNotification): GroupIdentity | null {
  const tmux = item.metadata?.tmux;
  const target = notificationTmuxTarget(item);
  const paneId = [tmux?.paneId, target].find(value => value && /^%\d+$/.test(value));
  // Bare pane numbers can recur after a tmux restart. Legacy records still
  // need a matching project before they can be linked to a live pane identity.
  const project = tmux?.sourceProject || item.metadata?.project?.name || '';
  const keyFor = (kind: string, value: string) => JSON.stringify(['tmux', item.channelId, project, kind, value]);
  const aliases: string[] = [];
  if (target && !/^%\d+$/.test(target)) aliases.push(keyFor('target', target));
  if (tmux?.session && /^\d+$/.test(tmux.window ?? '') && /^\d+$/.test(tmux.pane ?? '')) {
    aliases.push(keyFor('target', `${tmux.session}:${tmux.window}.${tmux.pane}`));
  }
  const agent = item.metadata?.agent;
  const thread = agent?.sourceThreadId || agent?.originThreadId || agent?.threadId;
  if (thread) aliases.push(JSON.stringify(['tmux', item.channelId, 'thread', thread]));
  if (paneId) {
    const legacyPaneKey = keyFor('pane', paneId);
    const key = tmux?.serverId && /^\d+:\d+$/.test(tmux.serverId)
      ? JSON.stringify(['tmux', item.channelId, 'server', tmux.serverId, paneId]) : legacyPaneKey;
    return { key, anchored: true, aliases, legacyPaneKey };
  }
  return aliases.length ? { key: aliases[0], anchored: false, aliases } : null;
}

function groupIdentity(item: AppNotification): GroupIdentity {
  return (item.type === 'plane' ? planeIdentity(item) : paneIdentity(item))
    ?? { key: JSON.stringify(['notification', item.id]), anchored: false, aliases: [] };
}

export function notificationGroupKey(item: AppNotification): string {
  return groupIdentity(item).key;
}

function addAlias(owners: Map<string, string | null>, alias: string, key: string) {
  const previous = owners.get(alias);
  owners.set(alias, previous === undefined || previous === key ? key : null);
}

export function groupNotifications(items: readonly AppNotification[]): { key: string; items: AppNotification[] }[] {
  const entries = [...items].sort((a, b) => b.timestamp - a.timestamp).map(item => ({ item, identity: groupIdentity(item) }));
  const stampedPanes = new Map<string, string | null>();
  for (const { identity } of entries) {
    if (identity.legacyPaneKey && identity.legacyPaneKey !== identity.key) {
      addAlias(stampedPanes, identity.legacyPaneKey, identity.key);
    }
  }

  const aliases = new Map<string, string | null>();
  for (const { identity } of entries) {
    if (!identity.anchored) continue;
    if (identity.legacyPaneKey === identity.key) identity.key = stampedPanes.get(identity.key) || identity.key;
    for (const alias of identity.aliases) addAlias(aliases, alias, identity.key);
  }

  const groups = new Map<string, AppNotification[]>();
  for (const { item, identity } of entries) {
    const matches = new Set(identity.anchored ? [] : identity.aliases.map(alias => aliases.get(alias)).filter(value => value !== undefined));
    const key = matches.size === 1 ? matches.values().next().value || identity.key : identity.key;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return Array.from(groups, ([key, items]) => ({ key, items }));
}
