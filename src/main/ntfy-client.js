const { EventEmitter } = require('events');
const { Notification, safeStorage } = require('electron');
const store = require('./store');
const crypto = require('crypto');
const { normalizePlaneNotification, planeCommentPreview, hydratePlaneNotifications, planeNotificationTitle, notificationDisplayTitle, tmuxSourceProject } = require('./notification-core');
const { readPlaneAttachment } = require('./plane-attachment');
const { PlaneDetailsClient, migratePlaneCredentials } = require('./plane-details');

function accessToken(channel) {
  return channel.encryptedAccessToken
    ? safeStorage.decryptString(Buffer.from(channel.encryptedAccessToken, 'base64')) : '';
}

function generateId() {
  return crypto.randomBytes(16).toString('hex');
}

function isValidTmuxTarget(target) {
  return typeof target === 'string'
    && target.length > 0
    && target.length <= 128
    && !target.startsWith('-')
    && /^[A-Za-z0-9_.:%@+/-]+$/.test(target);
}

function extractTmuxTargetFromMessage(message) {
  if (typeof message !== 'string') {
    return null;
  }

  const line = message
    .split('\n')
    .find(item => /^\s*(?:🖥\s*)?tmux\s*:/i.test(item));

  if (!line) {
    return null;
  }

  const match = line.match(/^\s*(?:🖥\s*)?tmux\s*:\s*([A-Za-z0-9_.:%@+/-]+)\s*$/i);
  return match ? match[1] : null;
}

function normalizeTmuxMetadata(data) {
  const tmux = data.tmux || data.metadata?.tmux;

  const session = tmux && typeof tmux === 'object' && tmux.session !== undefined && tmux.session !== null
    ? String(tmux.session)
    : null;
  const window = tmux && typeof tmux === 'object' && tmux.window !== undefined && tmux.window !== null
    ? String(tmux.window)
    : null;
  const pane = tmux && typeof tmux === 'object' && tmux.pane !== undefined && tmux.pane !== null
    ? String(tmux.pane)
    : null;

  let target = tmux && typeof tmux === 'object' && tmux.target !== undefined && tmux.target !== null
    ? String(tmux.target)
    : null;

  if (!target && session && window !== null && pane !== null) {
    target = `${session}:${window}.${pane}`;
  }

  if (!target) {
    target = extractTmuxTargetFromMessage(data.message);
  }

  if (!target || !isValidTmuxTarget(target)) {
    return null;
  }

  const tmuxMetadata = { target };
  const sourceProject = tmuxSourceProject(data.message);
  if (sourceProject) tmuxMetadata.sourceProject = sourceProject;
  if (session && !session.startsWith('%')) {
    tmuxMetadata.session = session;
  } else {
    const sessionMatch = target.match(/^([^:.%]+)/);
    if (sessionMatch) tmuxMetadata.session = sessionMatch[1];
  }
  if (window !== null) tmuxMetadata.window = window;
  if (pane !== null) tmuxMetadata.pane = pane;

  return tmuxMetadata;
}

function normalizeChainTestApp(data) {
  const value = data.chainTestApp
    || data.testApp
    || data.metadata?.chainTestApp
    || data.metadata?.testApp
    || data.metadata?.macos?.testApp;

  if (!value) {
    return null;
  }

  const app = String(value).trim().toLowerCase();
  if (app === 'calendar' || app === 'safari') {
    return app;
  }

  return null;
}

function extractProjectFromMessage(message) {
  if (typeof message !== 'string') return null;

  const line = message.split('\n').find(l => /^\s*📂\s/.test(l));
  if (!line) return null;

  const match = line.match(/^\s*📂\s+([^\s(]+)(?:\s*\(([^)]+)\))?\s*$/);
  if (!match) return null;

  const project = { name: match[1] };
  if (match[2]) project.branch = match[2];
  return project;
}

function normalizeNotificationMetadata(data) {
  const tmux = normalizeTmuxMetadata(data);
  const chainTestApp = normalizeChainTestApp(data);
  const project = extractProjectFromMessage(data.message);

  if (!tmux && !chainTestApp && !project) {
    return null;
  }

  const metadata = {};
  if (tmux) {
    metadata.tmux = tmux;
  }
  if (project) {
    metadata.project = project;
  }
  if (chainTestApp) {
    metadata.chainTestApp = chainTestApp;
  }

  return metadata;
}

class NtfyClient extends EventEmitter {
  constructor(notifications, onPlaneEvent, onNtfyEvent) {
    super();
    this.notifications = notifications;
    this.onPlaneEvent = onPlaneEvent;
    this.onNtfyEvent = onNtfyEvent;
    this.connections = new Map(); // channelId -> EventSource
    this.reconnectTimers = new Map();
    this.systemNotifications = new Map();
    this.planeDetails = new PlaneDetailsClient(fetch);
    this.planeDetailsQueue = Promise.resolve();
    this.planeDetailsPending = new Set();
    this.planeDetailsAttempts = new Map();
  }

  refreshPlaneNotifications() {
    if (this.stopping) return Promise.resolve([]);
    if (!this.planeRefresh) {
      this.planeRefresh = this.refreshPlaneRecords().finally(() => { this.planeRefresh = null; });
    }
    return this.planeRefresh;
  }

  async refreshPlaneRecords() {
    const channels = store.get('channels');
    const before = await this.notifications.list({ type: 'plane' });
    const items = hydratePlaneNotifications(before, channels);
    const changed = items.filter((item, index) => JSON.stringify(before[index]) !== JSON.stringify(item));
    if (changed.length && await this.notifications.updateContent(changed)) {
      this.emit('notification-updated');
    }
    for (const item of items) {
      const plane = item.metadata?.plane;
      const channel = channels.find(source => source.id === item.channelId);
      if (!plane?.issueId || !plane.projectId || (plane.issueIdentifier && plane.issueName)
        || !channel?.encryptedPlaneApiKey) continue;
      const key = JSON.stringify([channel.id, plane.workspaceSlug, plane.projectId, plane.issueId]);
      if (this.planeDetailsPending.has(key) || Date.now() - (this.planeDetailsAttempts.get(key) || 0) < 60000) continue;
      this.planeDetailsPending.add(key);
      // Serialize lookups to avoid bursting the Plane API when replaying history.
      this.planeDetailsQueue = this.planeDetailsQueue.then(async () => {
        const currentChannel = store.get('channels').find(source => source.id === channel.id);
        if (!currentChannel?.encryptedPlaneApiKey) return;
        this.planeDetailsAttempts.set(key, Date.now());
        const apiKey = safeStorage.decryptString(Buffer.from(currentChannel.encryptedPlaneApiKey, 'base64'));
        const details = await this.planeDetails.read(currentChannel, plane, apiKey);
        if (!details.issueName && !details.issueIdentifier) return;
        // Read fresh state after I/O so navigation/dismissal during lookup is preserved.
        const latest = (await this.notifications.list({ channelId: channel.id, type: 'plane' })).flatMap(entry => {
          const previous = entry.metadata?.plane;
          if (entry.channelId !== channel.id || previous?.issueId !== plane.issueId
            || previous.projectId !== plane.projectId || previous.workspaceSlug !== plane.workspaceSlug) return [];
          const metadata = { ...previous,
            issueIdentifier: previous.issueIdentifier || details.issueIdentifier,
            issueName: previous.issueName || details.issueName,
          };
          return [{ ...entry, title: planeNotificationTitle(metadata, entry.title), metadata: { ...entry.metadata, plane: metadata } }];
        });
        if (await this.notifications.updateContent(latest)) this.emit('notification-updated');
      }).catch(() => {
        // The original reminder remains usable offline or without API permission.
      }).finally(() => this.planeDetailsPending.delete(key));
    }
    return items;
  }

  resetPlaneDetails() {
    this.planeDetails = new PlaneDetailsClient(fetch);
    this.planeDetailsAttempts.clear();
    void this.refreshPlaneNotifications().catch(error => console.error('[notifications]', error.message));
  }

  subscribeToChannel(channel) {
    if (this.stopping) return;
    if (this.connections.has(channel.id)) {
      console.log(`Already subscribed to channel: ${channel.name}`);
      return;
    }

    const url = `${channel.url}/sse`;
    console.log(`Subscribing to: ${url}`);

    // 使用 fetch 的 EventSource 替代方案（因为 Node.js 没有原生 EventSource）
    this.startSSEConnection(channel);
  }

  async startSSEConnection(channel) {
    const controller = new AbortController();
    this.connections.set(channel.id, controller);

    try {
      const channelNotifications = await this.notifications.list({ channelId: channel.id });
      const ignoredTimestamp = channel.type === 'plane' ? await this.notifications.ignoredNtfyTimestamp(channel.id) : 0;
      if (controller.signal.aborted || this.connections.get(channel.id) !== controller) return;
      const lastTimestamp = channelNotifications.reduce((latest, item) => Math.max(latest, item.timestamp), ignoredTimestamp);
      const sinceTimestamp = lastTimestamp >= 1e12 ? Math.floor(lastTimestamp / 1000) : lastTimestamp;
      const needsRecovery = channel.type === 'plane' && channelNotifications.some(item =>
        item.metadata?.plane?.parseError || item.metadata?.plane?.attachment?.status === 'error');
      const sinceParam = sinceTimestamp > 0 && !needsRecovery ? `since=${sinceTimestamp}` : 'since=all';
      const url = `${channel.url.replace(/\/+$/, '')}/json?${sinceParam}`;
      const headers = {};
      if (channel.encryptedAccessToken) {
        headers.Authorization = `Bearer ${accessToken(channel)}`;
      }
      const response = await fetch(url, {
        method: 'GET',
        signal: controller.signal,
        headers
      });
      if (!response.ok || !response.body) throw new Error(`ntfy HTTP ${response.status}`);

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let pending = '';
      const consume = async (line) => {
        if (!line.trim() || controller.signal.aborted) return;
        let data;
        try {
          data = JSON.parse(line);
        } catch {
          console.warn(`Invalid ntfy JSON for ${channel.name}`);
          return;
        }
        if (data.event === 'message') await this.receiveNotification(channel, data, controller.signal);
      };

      try {
        while (!controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) {
            pending += decoder.decode();
            await consume(pending);
            break;
          }
          pending += decoder.decode(value, { stream: true });
          const lines = pending.split('\n');
          pending = lines.pop();
          for (const line of lines) await consume(line);
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    } catch (error) {
      if (error.name !== 'AbortError') {
        console.error(`Connection error for ${channel.name}:`, error);
      }
    } finally {
      // A clean EOF also needs reconnecting; compare controllers so an old
      // connection cannot resurrect a removed or replaced subscription.
      if (this.connections.get(channel.id) === controller && !controller.signal.aborted) {
        const timer = setTimeout(() => {
          this.reconnectTimers.delete(channel.id);
          if (this.connections.get(channel.id) === controller) this.startSSEConnection(channel);
        }, 5000);
        timer.unref?.();
        this.reconnectTimers.set(channel.id, timer);
      }
    }
  }

  async receiveNotification(channel, data, signal) {
    if (channel.type !== 'plane' || !data.attachment?.url) return this.handleNotification(channel, data);
    const existing = await this.notifications.findNtfy(channel.id, data.id);
    if (existing?.metadata?.plane?.attachment?.status === 'loaded') return;
    if (!existing && await this.notifications.hasNtfyDelivery(channel.id, data.id)) return;
    const attachment = {
      url: data.attachment.url,
      name: data.attachment.name || 'attachment.json',
      ...(typeof data.attachment.size === 'number' ? { size: data.attachment.size } : {}),
      status: 'loaded',
    };
    let received = data;
    try {
      const message = await readPlaneAttachment(channel.url, attachment, { token: accessToken(channel), signal, fetchImpl: fetch });
      received = { ...data, message };
    } catch (error) {
      attachment.status = 'error';
      attachment.error = error.name === 'AbortError'
        ? '正文附件读取超时或中断，请重试' : error.message;
    }
    return this.handleNotification(channel, received, attachment);
  }

  async retryAttachment(id) {
    const item = await this.notifications.get(id);
    const attachment = item?.metadata?.plane?.attachment;
    if (!attachment || !item.ntfyId) throw new Error('没有可重试的正文附件');
    const channel = store.get('channels').find(source => source.id === item.channelId);
    if (!channel) throw new Error('通知来源已移除，无法重试附件');
    await this.receiveNotification(channel, {
      id: item.ntfyId, time: item.timestamp,
      message: item.metadata.plane.rawPayload,
      click: item.metadata.plane.sourceClick,
      attachment,
    });
  }

  async isOwnPlaneEvent(channel, plane) {
    if (!plane.actorId || plane.parseError || plane.attachment?.status === 'error') return false;
    const currentChannel = store.get('channels').find(source => source.id === channel.id);
    if (!currentChannel?.encryptedPlaneApiKey) return false;
    try {
      const client = this.planeDetails;
      const key = safeStorage.decryptString(Buffer.from(currentChannel.encryptedPlaneApiKey, 'base64'));
      const userId = await client.currentUserId(currentChannel, key);
      return this.planeDetails === client && userId === plane.actorId;
    } catch {
      return false;
    }
  }

  async handleNotification(channel, data, attachment) {
    if (this.stopping) return;
    // 去重：ntfy 消息 ID 已存在则跳过
    const existing = data.id && await this.notifications.findNtfy(channel.id, data.id);
    if (this.stopping) return;
    if (existing && (!attachment || existing.metadata?.plane?.attachment?.status === 'loaded')) {
      return;
    }

    const rawTimestamp = data.time ?? Date.now();
    const normalizedTimestamp = rawTimestamp < 1e12 ? rawTimestamp * 1000 : rawTimestamp;

    const type = channel.type || 'tmux-agent';
    if (type === 'plane' && !existing && await this.notifications.hasNtfyDelivery(channel.id, data.id)) return;
    const plane = type === 'plane'
      ? normalizePlaneNotification(channel, data.message || '', data.click)
      : null;
    const metadata = plane?.metadata || normalizeNotificationMetadata(data);
    if (plane && attachment) {
      metadata.plane.attachment = attachment;
      if (typeof data.click === 'string') metadata.plane.sourceClick = data.click;
      if (attachment.status === 'error') {
        plane.title = 'RtiTek Plane · 正文未载入';
        plane.message = attachment.error;
        delete metadata.plane.parseError;
      }
    }
    if (plane && !this.stopping) await this.onPlaneEvent?.(channel, metadata.plane, normalizedTimestamp);
    if (this.stopping) return;
    const notification = {
      id: existing?.id || generateId(),
      ntfyId: data.id || null,
      channelId: channel.id,
      type,
      title: plane?.title || data.title || channel.name,
      message: plane?.message || data.message || '',
      timestamp: normalizedTimestamp,
      read: false,
      ...(plane ? { completedAt: null } : {})
    };

    if (metadata) {
      notification.metadata = metadata;
    }
    if (!plane) await this.onNtfyEvent?.(channel, notification);
    if (this.stopping) return;
    const ignore = plane && await this.isOwnPlaneEvent(channel, metadata.plane);
    if (this.stopping) return;
    if (ignore) {
      if (await this.notifications.discardNtfy(notification, existing?.id)) {
        this.systemNotifications.get(notification.id)?.close();
        this.emit('notification-updated');
      }
      return;
    }
    // Repairs keep the local identity and explicit acknowledgement/completion.
    if (existing) {
      Object.assign(existing, { title: plane.title, message: plane.message, metadata });
      await this.notifications.updateContent([existing]);
      this.emit('notification-updated', existing);
      await this.refreshPlaneNotifications();
      return;
    }
    if (!await this.notifications.insert(notification)) return;
    if (this.stopping) return;
    this.presentNotification(notification);
    if (plane) await this.refreshPlaneNotifications();
  }

  presentNotification(notification) {
    if (this.stopping) return;
    this.emit('notification', notification);
    const plane = notification.type === 'plane';
    const metadata = notification.metadata;

    // 显示系统通知
    const settings = store.get('settings');
    const cleanTitle = notificationDisplayTitle(notification);
    const project = metadata?.project;
    const projectLabel = project
      ? (project.branch ? `${project.name} (${project.branch})` : project.name)
      : null;
    const cleanBody = plane
      ? (metadata.plane.attachment?.error || planeCommentPreview(metadata.plane.rawPayload)
        || (metadata.plane.event === 'issue_comment' ? '评论无正文' : metadata.plane.rawPayload.slice(0, 1000)))
      : notification.message
      .split('\n')
      .filter(line => !/^\s*(?:🖥\s*)?tmux\s*:/i.test(line) && !/^\s*📂\s/.test(line)
        && !(metadata?.tmux?.sourceProject && tmuxSourceProject(line) === metadata.tmux.sourceProject))
      .join('\n')
      .trim();

    if (!Notification.isSupported()) return;
    const systemNotification = new Notification({
      title: cleanTitle,
      subtitle: plane ? 'RtiTek Plane' : projectLabel || undefined,
      body: cleanBody || notification.message,
      silent: !settings.soundEnabled
    });

    systemNotification.on('click', () => {
      this.emit('notification-clicked', notification);
    });
    systemNotification.on('close', () => this.systemNotifications.delete(notification.id));
    this.systemNotifications.set(notification.id, systemNotification);

    systemNotification.show();

  }

  unsubscribeFromChannel(channelId) {
    clearTimeout(this.reconnectTimers.get(channelId));
    this.reconnectTimers.delete(channelId);
    const controller = this.connections.get(channelId);
    if (controller) {
      controller.abort();
      this.connections.delete(channelId);
      console.log(`Unsubscribed from channel: ${channelId}`);
    }
  }

  unsubscribeAll() {
    this.stopping = true;
    for (const timer of this.reconnectTimers.values()) clearTimeout(timer);
    this.reconnectTimers.clear();
    for (const [channelId, controller] of this.connections) {
      controller.abort();
    }
    this.connections.clear();
  }

  async subscribeToAllChannels() {
    const channels = migratePlaneCredentials(store.get('channels'), store.get('planeConfig'));
    store.set('channels', channels);
    await this.refreshPlaneNotifications();
    channels.forEach(channel => {
      this.subscribeToChannel(channel);
    });
  }
}

module.exports = NtfyClient;
