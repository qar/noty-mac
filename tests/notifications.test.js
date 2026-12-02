const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {
  channelFromInput, normalizePlaneNotification, planeCommentPreview, safeWebUrl,
  hydratePlaneNotifications,
  isPendingNotification, retainNotifications, clearReadNotifications, setNotificationCompleted, setNotificationsDismissed,
} = require('../dist/main/notification-core');

const channel = { id: 'plane', name: 'RtiTek Plane', type: 'plane', url: 'https://ntfy.example/plane', planeBaseUrl: 'https://plane.example' };
const payload = {
  event: 'issue', action: 'updated', workspace_slug: 'rtitek',
  data: { id: 'issue-1', project: 'project-1', name: 'Fix login (mobile)', sequence_id: 42 },
  activity: { field: 'state', old_value: 'Todo', new_value: 'Done', actor: { display_name: 'Anran' } },
};

test('legacy subscriptions default to tmux and Plane configuration is validated', () => {
  assert.deepEqual(channelFromInput('AI', 'my-topic'), { name: 'AI', url: 'https://ntfy.sh/my-topic', type: 'tmux-agent' });
  assert.equal(channelFromInput('', 'https://ntfy.example/topic/', { type: 'plane', planeBaseUrl: 'https://plane.example/' }).planeBaseUrl, 'https://plane.example');
  for (const value of ['', 'file:///tmp/x', 'https://example.com', 'https://example.com/topic?q=1', 'https://user:pass@example.com/topic']) {
    assert.throws(() => channelFromInput('x', value));
  }
  assert.throws(() => channelFromInput('', 'topic', { type: 'plane' }));
  assert.throws(() => channelFromInput('', 'topic', { type: 'other' }));
});

test('Plane issue and comment events resolve to the task and preserve filtering metadata', () => {
  const item = normalizePlaneNotification(channel, JSON.stringify(payload));
  assert.equal(item.title, 'Fix login (mobile)');
  assert.match(item.message, /Anran.*state.*Todo.*Done/);
  assert.equal(item.metadata.plane.url, 'https://plane.example/rtitek/projects/project-1/issues/issue-1');
  assert.equal(item.metadata.plane.field, 'state');
  assert.deepEqual(JSON.parse(item.metadata.plane.rawPayload), payload);

  const comment = normalizePlaneNotification(channel, JSON.stringify({
    ...payload, event: 'issue_comment', action: 'created',
    data: { id: 'comment-1', issue: 'issue-1', project: 'project-1' },
  }));
  assert.equal(comment.metadata.plane.issueId, 'issue-1');
  assert.equal(comment.metadata.plane.url, item.metadata.plane.url);
  const fallback = normalizePlaneNotification({ ...channel, planeWorkspaceSlug: 'fallback' }, JSON.stringify({
    event: 'issue', data: { id: 'i', project: { id: 'p', identifier: 'APP' }, sequence_id: 3, name: 'Task' },
  }));
  assert.equal(fallback.title, 'APP-3 Task');
  assert.equal(fallback.metadata.plane.url, 'https://plane.example/fallback/projects/p/issues/i');
});

test('unknown and malformed events are retained with no invented task destination', () => {
  for (const value of ['not json', 'null', '[]', '{}']) {
    const result = normalizePlaneNotification(channel, value);
    assert.ok(result.metadata.plane.parseError);
    assert.equal(result.metadata.plane.url, null);
    assert.equal(result.metadata.plane.rawPayload, value);
  }
  const project = normalizePlaneNotification(channel, JSON.stringify({ event: 'project', data: { id: 'p' } }));
  assert.equal(project.metadata.plane.url, null);
  const deleted = normalizePlaneNotification(channel, JSON.stringify({ event: 'issue', action: 'deleted', data: { id: 'i' } }));
  assert.equal(deleted.metadata.plane.issueId, 'i');
  assert.equal(deleted.metadata.plane.url, null);
});

test('only HTTP(S) browser links are accepted, with path components encoded', () => {
  for (const value of ['javascript:alert(1)', 'file:///tmp/test', 'https://u:p@example.com', '//example.com']) assert.equal(safeWebUrl(value), null);
  const item = normalizePlaneNotification(channel, JSON.stringify({ ...payload, data: { id: 'a/b?c', project: 'p' } }), 'javascript:alert(1)');
  assert.equal(item.metadata.plane.url, 'https://plane.example/rtitek/projects/p/issues/a%2Fb%3Fc');
  assert.equal(normalizePlaneNotification(channel, '{}', 'https://plane.example/task').metadata.plane.url, 'https://plane.example/task');
});

test('reading, clearing, retention and restart preserve every Plane event until explicit completion', () => {
  const pending = { id: 'p', type: 'plane', read: true, completedAt: null };
  const completed = { id: 'c', type: 'plane', read: true, completedAt: 1 };
  const items = [...Array.from({ length: 1100 }, (_, i) => ({ id: `tmux-${i}`, read: true })), pending, completed];
  const retained = JSON.parse(JSON.stringify(retainNotifications(items)));
  assert.equal(retained.length, 1002);
  assert.deepEqual(clearReadNotifications(retained), [pending, completed]);
  assert.equal(isPendingNotification(pending), true);
  const done = setNotificationCompleted(retained, 'p', true, 123).find(item => item.id === 'p');
  assert.equal(isPendingNotification(done), false);
  const restored = setNotificationCompleted([done], 'p', false)[0];
  assert.equal(isPendingNotification(restored), true);
  assert.equal(restored.completedAt, null);
});

test('dismissal and restore preserve reminder content and only affect the requested entries', () => {
  const plane = { id: 'plane', type: 'plane', read: false, completedAt: null, metadata: { plane: { rawPayload: '{"event":"issue"}' } } };
  const tmux = { id: 'tmux', read: false, message: 'tmux message' };
  const unrelated = { ...plane, id: 'another-event-for-same-task' };
  const items = [plane, tmux, unrelated];
  const dismissed = setNotificationsDismissed(items, ['plane', 'tmux'], true, 123);
  assert.equal(dismissed[0].completedAt, 123);
  assert.equal(dismissed[0].read, true);
  assert.equal(dismissed[1].read, true);
  assert.deepEqual(dismissed[2], unrelated);
  assert.equal(isPendingNotification(dismissed[0]), false);
  assert.equal(isPendingNotification(dismissed[1]), false);
  assert.deepEqual(setNotificationsDismissed(dismissed, ['plane', 'tmux'], true, 456), dismissed);
  const restored = setNotificationsDismissed(JSON.parse(JSON.stringify(dismissed)), ['plane', 'tmux'], false);
  assert.deepEqual(restored, items);
  assert.equal(plane.read, false);
});

function loadClient(fetchImpl) {
  const state = { notifications: [], settings: { soundEnabled: false }, channels: [] };
  const store = { get: key => structuredClone(state[key]), set: (key, value) => { state[key] = structuredClone(value); } };
  const timers = [];
  const notices = [];
  const nativeNotifications = [];
  class Notification extends require('node:events').EventEmitter {
    static isSupported() { return true; }
    constructor(options) { super(); notices.push(options); nativeNotifications.push(this); }
    show() {}
    close() { this.emit('close'); }
  }
  const context = {
    module: { exports: {} }, console, AbortController, TextDecoder, Buffer,
    fetch: fetchImpl,
    setTimeout: callback => { const timer = { callback }; timers.push(timer); return timer; },
    clearTimeout: timer => { if (timer) timer.cleared = true; },
    require: name => name === 'electron' ? { Notification, safeStorage: { decryptString: value => value.toString() } } : name === './store' ? store
      : name === './notification-core' ? require('../dist/main/notification-core')
      : name === './plane-attachment' ? require('../dist/main/plane-attachment')
      : name === './plane-details' ? require('../dist/main/plane-details') : require(name),
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../dist/main/ntfy-client'), 'utf8'), context);
  return { client: new context.module.exports(require('./helpers/notification-repository')(state)), state, timers, notices, nativeNotifications };
}

test('Plane comments expose task details, author and actual creation time separately from body', () => {
  const raw = JSON.stringify({ event: 'issue_comment', action: 'created', data: {
    id: 'comment', issue: { id: 'i', name: 'Long task title', sequence_id: 12, project: { id: 'p', identifier: 'APP' } },
    project: 'p', created_at: '2026-10-15T07:34:59.131888Z', updated_at: '2026-10-16T08:00:00Z',
    created_by: 'author', comment_html: '<p>Oct 16: quoted time in comment</p>',
  }, activity: { actor: { id: 'author', display_name: 'Comment author' } } });
  const item = normalizePlaneNotification(channel, raw);
  assert.equal(item.title, 'APP-12 Long task title');
  assert.equal(item.metadata.plane.commentAuthor, 'Comment author');
  assert.equal(item.metadata.plane.commentCreatedAt, '2026-10-15T07:34:59.131Z');
  assert.equal(item.metadata.plane.rawPayload, raw);
  const edited = JSON.parse(raw);
  edited.action = 'updated';
  edited.activity.actor = { id: 'editor', display_name: 'Different editor' };
  edited.data.created_at = 'invalid';
  const result = normalizePlaneNotification(channel, JSON.stringify(edited));
  assert.equal(result.metadata.plane.commentAuthor, undefined);
  assert.equal(result.metadata.plane.commentCreatedAt, undefined);
  edited.data.created_by = { id: 'author', first_name: 'Original', last_name: 'Author' };
  assert.equal(normalizePlaneNotification(channel, JSON.stringify(edited)).metadata.plane.commentAuthor, 'Original Author');
});

test('historic Plane reminders hydrate task details without changing content, identity or dismissal', () => {
  const raw = JSON.stringify({ event: 'issue_comment', data: { issue: 'i', project: 'p', created_at: '2026-10-15T07:34:59Z' }, activity: { actor: { display_name: 'Author' } } });
  const old = { id: 'comment', type: 'plane', channelId: channel.id, title: 'Old fallback', message: 'Old summary', timestamp: 10, read: true, completedAt: 20,
    metadata: { plane: { ...normalizePlaneNotification(channel, raw).metadata.plane, commentAuthor: undefined, commentCreatedAt: undefined } } };
  const taskRaw = JSON.stringify({ event: 'issue', data: { id: 'i', project: { id: 'p', identifier: 'APP' }, sequence_id: 12, name: 'Task name' } });
  const task = { ...old, id: 'task', timestamp: 15, ...normalizePlaneNotification(channel, taskRaw) };
  const other = { ...old, id: 'other', channelId: 'another-source' };
  const hydrated = hydratePlaneNotifications([old, task, other], [channel]);
  assert.equal(hydrated[0].title, 'APP-12 Task name');
  assert.equal(hydrated[0].metadata.plane.commentAuthor, 'Author');
  assert.equal(hydrated[0].metadata.plane.commentCreatedAt, '2026-10-15T07:34:59.000Z');
  assert.equal(hydrated[0].metadata.plane.rawPayload, raw);
  for (const key of ['id', 'message', 'read', 'completedAt', 'timestamp']) assert.equal(hydrated[0][key], old[key]);
  assert.notEqual(hydrated[2].title, hydrated[0].title);
  assert.deepEqual(hydratePlaneNotifications(hydrated, [channel]), hydrated);
  const removedSource = { ...old, metadata: { plane: { ...old.metadata.plane, workspaceSlug: 'removed-team' } } };
  assert.equal(hydratePlaneNotifications([removedSource], [])[0].metadata.plane.workspaceSlug, 'removed-team');
});

test('background Plane lookups deduplicate tasks and preserve dismissal performed during I/O', async () => {
  let resolveIssue;
  const calls = [];
  const { client, state } = loadClient(async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/issues/issue-1/')) return new Promise(resolve => { resolveIssue = resolve; });
    return Response.json({ identifier: 'APP' });
  });
  const source = { ...channel, planeWorkspaceSlug: 'rtitek', encryptedPlaneApiKey: Buffer.from('test-plane-key').toString('base64') };
  state.channels = [source];
  const raw = JSON.stringify({ event: 'issue_comment', workspace_slug: 'rtitek', data: { issue: 'issue-1', project: 'project-1' } });
  await client.handleNotification(source, { id: 'one', message: raw });
  await client.handleNotification(source, { id: 'two', message: raw });
  await new Promise(resolve => setImmediate(resolve));
  state.notifications[0].read = true;
  state.notifications[0].completedAt = 123;
  resolveIssue(Response.json({ name: 'Task from API', sequence_id: 12 }));
  await client.planeDetailsQueue;
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.headers['X-API-Key'], 'test-plane-key');
  for (const item of state.notifications) {
    assert.equal(item.title, 'APP-12 Task from API');
    assert.equal(item.metadata.plane.rawPayload, raw);
  }
  assert.equal(state.notifications[0].completedAt, 123);
  assert.equal(state.notifications[1].completedAt, null);
  await client.refreshPlaneNotifications();
  await client.planeDetailsQueue;
  assert.equal(calls.length, 2);
});

test('unavailable Plane API keeps reminders and backs off retries', async () => {
  let calls = 0;
  const { client, state } = loadClient(async () => { calls++; return new Response('', { status: 403 }); });
  const source = { ...channel, encryptedPlaneApiKey: Buffer.from('test-key').toString('base64') };
  state.channels = [source];
  await client.handleNotification(source, { id: 'one', message: JSON.stringify(payload) });
  await client.planeDetailsQueue;
  await client.refreshPlaneNotifications();
  await client.planeDetailsQueue;
  assert.equal(calls, 1);
  assert.equal(state.notifications[0].read, false);
  assert.equal(state.notifications[0].title, payload.data.name);
});

test('ntfy delivery deduplicates per subscription without coalescing events for the same task', async () => {
  const { client, state, notices } = loadClient();
  const data = { id: 'event-1', time: 1780000000, message: JSON.stringify(payload) };
  await client.handleNotification(channel, data);
  await client.handleNotification(channel, data);
  await client.handleNotification(channel, { ...data, id: 'event-2' });
  assert.equal(state.notifications.length, 2);
  assert.equal(state.notifications[0].completedAt, null);
  assert.equal(state.notifications[0].timestamp, 1780000000000);
  assert.equal(notices[0].title, 'Fix login (mobile)');
  await client.handleNotification({ ...channel, id: 'another-source' }, data);
  assert.equal(state.notifications.length, 3);
  await client.handleNotification({ id: 'legacy', name: 'AI' }, { id: 'old', message: 'done\ntmux: %1' });
  assert.equal(state.notifications[0].type, 'tmux-agent');
  assert.equal(state.notifications[0].metadata.tmux.target, '%1');
});

test('Plane ignores the authenticated event actor and keeps changes made by someone else', async () => {
  const requests = [];
  const { client, state, notices } = loadClient(async (url, options) => {
    requests.push({ url, key: options.headers['X-API-Key'] });
    return url.endsWith('/users/me/') ? Response.json({ id: 'self' }) : new Response('');
  });
  const source = { ...channel, encryptedPlaneApiKey: Buffer.from('personal-key').toString('base64') };
  state.channels = [source];
  const message = actor => JSON.stringify({ event: 'issue_comment', action: 'updated',
    data: { created_by: 'self', updated_by: actor, comment_stripped: 'Edit' }, activity: { actor: { id: actor } } });
  const own = { id: 'own', time: 1780000000, message: message('self') };
  await client.handleNotification(source, own);
  await client.startSSEConnection(source);
  await client.handleNotification(source, own);
  await client.handleNotification(source, { id: 'peer', message: message('peer') });
  assert.deepEqual(state.notifications.map(item => item.ntfyId), ['peer']);
  assert.deepEqual(state.ignoredNtfy.map(item => item.ntfyId), ['own']);
  assert.equal(state.notifications[0].metadata.plane.actorId, 'peer');
  assert.equal(notices.length, 1);
  assert.deepEqual(requests[0], { url: `${channel.planeBaseUrl}/api/v1/users/me/`, key: 'personal-key' });
  assert.match(requests[1].url, /since=1780000000$/);
  assert.equal(requests.length, 2);
});

test('a recovered attachment is discarded once its Plane actor is confirmed as the current user', async () => {
  let available = false;
  let downloads = 0;
  const { client, state, notices } = loadClient(async url => {
    if (url.endsWith('/users/me/')) return Response.json({ id: 'self' });
    downloads++;
    return available ? Response.json({ event: 'issue_comment', action: 'updated', data: { updated_by: 'self' } })
      : new Response('', { status: 410 });
  });
  const source = { ...channel, encryptedPlaneApiKey: Buffer.from('personal-key').toString('base64') };
  state.channels = [source];
  const data = { id: 'own-attachment', message: 'Attachment', attachment: { url: 'https://ntfy.example/file/comment.json' } };
  await client.receiveNotification(source, data);
  const [placeholder] = state.notifications;
  assert.equal(placeholder.metadata.plane.attachment.status, 'error');
  available = true;
  await client.retryAttachment(placeholder.id);
  await client.receiveNotification(source, data);
  assert.equal(downloads, 2);
  assert.deepEqual(state.notifications, []);
  assert.equal(notices.length, 1);
  assert.equal(client.systemNotifications.size, 0);
});

test('ntfy preserves a separate terminal source after stripping custom fields in transit', async () => {
  const { client, state, notices } = loadClient();
  const message = 'tmux: %34\ntmux-source: {"project":"hl-trv-app"}\n📂 rtm-review-283\n\nReview completed';
  await client.handleNotification({ id: 'ai', name: 'AI' }, { id: 'review', title: 'Codex update', message });
  assert.equal(state.notifications[0].metadata.tmux.sourceProject, 'hl-trv-app');
  assert.equal(state.notifications[0].metadata.project.name, 'rtm-review-283');
  assert.equal(state.notifications[0].message, message);
  assert.equal(notices[0].body, 'Review completed');
  assert.equal(notices[0].subtitle, 'rtm-review-283');
});

test('native AI notifications share a neutral title while preserving the original routing data', async () => {
  for (const title of ['Codex 更新', 'Claude Code 更新', 'Gemini update']) {
    const { client, state, notices } = loadClient();
    await client.handleNotification({ id: 'ai', name: 'Claude Code 更新' }, {
      id: 'agent-event', title, message: 'tmux: %34\ntmux-source: {"project":"source"}\nWork completed',
    });
    assert.equal(notices[0].title, 'AI 通知');
    assert.equal(notices[0].body, 'Work completed');
    assert.equal(state.notifications[0].title, title);
    assert.equal(state.notifications[0].metadata.tmux.target, '%34');
    assert.equal(state.notifications[0].metadata.tmux.sourceProject, 'source');
    assert.equal(state.notifications[0].read, false);
  }
});

test('malformed terminal source markers remain content and do not override project validation', async () => {
  for (const marker of ['not json', '{"project":"/work/source"}', '{"project":".."}', '{"project":42}', 'null']) {
    const { client, state, notices } = loadClient();
    await client.handleNotification({ id: 'ai', name: 'AI' }, { id: 'review', message: `tmux: %34\ntmux-source: ${marker}\nDone` });
    assert.equal(state.notifications[0].metadata.tmux.sourceProject, undefined);
    assert.match(notices[0].body, /tmux-source:/);
  }
});

test('ntfy stream reconstructs split UTF-8 JSON, processes final lines and reconnects on EOF', async () => {
  const content = [
    { event: 'open' },
    { event: 'message', id: 'one', message: JSON.stringify({ ...payload, data: { ...payload.data, name: '中文任务' } }) },
    { event: 'message', id: 'two', message: JSON.stringify(payload) },
  ].map(item => JSON.stringify(item)).join('\n');
  const bytes = new TextEncoder().encode(content);
  const { client, state, timers } = loadClient(async () => new Response(new ReadableStream({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += 7) controller.enqueue(bytes.slice(offset, offset + 7));
      controller.close();
    },
  })));
  await client.startSSEConnection(channel);
  assert.equal(state.notifications.length, 2);
  assert.equal(state.notifications[1].title, '中文任务');
  assert.equal(timers.length, 1);
  client.unsubscribeFromChannel(channel.id);
  assert.equal(timers[0].cleared, true);
  timers[0].callback();
  assert.equal(client.connections.size, 0);
});

test('removing a subscription during its SQLite read cannot start a late connection', async () => {
  let release;
  let requests = 0;
  const { client, timers } = loadClient(async () => { requests++; throw new Error('Unexpected network request'); });
  client.notifications.list = () => new Promise(resolve => { release = resolve; });
  const pending = client.startSSEConnection(channel);
  client.unsubscribeFromChannel(channel.id);
  release([]);
  await pending;
  assert.equal(requests, 0);
  assert.equal(client.connections.size, 0);
  assert.equal(timers.length, 0);
});

test('Plane JSON attachments are read and persisted instead of the ntfy file placeholder', async () => {
  const raw = JSON.stringify({ event: 'issue_comment', action: 'created',
    data: { id: 'comment', issue: 'task', project: 'project', comment_html: '<p>Test comment</p>' },
    activity: { field: null, actor: { display_name: 'Tester' } },
  });
  const envelope = { event: 'message', id: 'attachment-event', message: 'You received a file: attachment.json',
    attachment: { url: 'https://ntfy.example/file/fixture.json', name: 'attachment.json', size: Buffer.byteLength(raw) },
  };
  const { client, state } = loadClient(async url => new Response(url.includes('/file/') ? raw : JSON.stringify(envelope) + '\n'));
  await client.startSSEConnection({ ...channel, planeWorkspaceSlug: 'rtitek' });
  assert.equal(state.notifications[0].metadata.plane.rawPayload, raw);
  assert.equal(state.notifications[0].metadata.plane.url, 'https://plane.example/rtitek/projects/project/issues/task');
  assert.equal(state.notifications[0].read, false);
});

test('comment payloads without a workspace slug retain their complete body and use configured workspace', () => {
  const raw = fs.readFileSync(require.resolve('./fixtures/plane-comment.json'), 'utf8');
  const withoutWorkspace = normalizePlaneNotification(channel, raw);
  assert.equal(withoutWorkspace.metadata.plane.url, null);
  assert.equal(withoutWorkspace.metadata.plane.rawPayload, raw);
  const withWorkspace = normalizePlaneNotification({ ...channel, planeWorkspaceSlug: 'company' }, raw);
  assert.equal(withWorkspace.metadata.plane.url, 'https://plane.example/company/projects/55555555-5555-4555-8555-555555555555/issues/77777777-7777-4777-8777-777777777777');
  assert.equal(JSON.parse(withWorkspace.metadata.plane.rawPayload).data.comment_html, '<p>测试评论</p><p>Raw comment content.</p>');
});

test('comment previews extract readable HTML text and preserve complete raw payloads in native notifications', async () => {
  const raw = JSON.stringify({ event: 'issue_comment', action: 'created', data: {
    comment_html: '<p>修复 <strong>App</strong> &amp; Web</p><p>详情<br><a href="https://example.com">查看任务</a></p><script>alert(1)</script><style>p{color:red}</style><img src="https://example.com/track" onerror="alert(1)">',
  } });
  const expected = '修复 App & Web 详情 查看任务';
  assert.equal(planeCommentPreview(raw), expected);
  const { client, state, notices } = loadClient();
  await client.handleNotification(channel, { id: 'comment-preview', message: raw });
  assert.equal(notices[0].body, expected);
  assert.equal(state.notifications[0].metadata.plane.rawPayload, raw);
  assert.equal(state.notifications[0].read, false);
  assert.equal(state.notifications[0].completedAt, null);
});

test('Plane reply previews show the newly added comment without the quoted conversation', async () => {
  const quoted = '旧评论正文'.repeat(80);
  const body = '麻烦世新确认下固件行为';
  const html = `<blockquote data-reply-to="previous-comment"><p>旧作者 · Nov 16, 2026</p><blockquote><p>${quoted}</p></blockquote></blockquote><p><mention-component entity_name="user_mention"></mention-component> ${body}</p>`;
  for (const action of ['created', 'updated']) {
    for (const stripped of [undefined, `旧作者 ${quoted} ${body}`]) {
      const raw = JSON.stringify({ event: 'issue_comment', action, data: { comment_html: html, comment_stripped: stripped } });
      assert.equal(planeCommentPreview(raw), body);
      const { client, state, notices } = loadClient();
      await client.handleNotification(channel, { id: 'reply-preview', message: raw });
      assert.equal(notices[0].body, body);
      assert.equal(state.notifications[0].metadata.plane.rawPayload, raw);
      assert.equal(state.notifications[0].read, false);
    }
  }
});

test('reply-only and empty comments do not fall back to quoted text or JSON in native notifications', async () => {
  for (const html of ['<blockquote data-reply-to="previous-comment"><p>旧评论</p></blockquote><p><br></p>', '<p><br></p>']) {
    const raw = JSON.stringify({ event: 'issue_comment', action: 'created', data: { comment_html: html, comment_stripped: '旧评论' } });
    assert.equal(planeCommentPreview(raw), null);
    const { client, state, notices } = loadClient();
    await client.handleNotification(channel, { id: 'reply-only', message: raw });
    assert.equal(notices[0].body, '评论无正文');
    assert.equal(state.notifications[0].metadata.plane.rawPayload, raw);
  }
});

test('authored blockquotes and plain-text-only comments remain visible', () => {
  const raw = JSON.stringify({ event: 'issue_comment', data: { comment_html: '<blockquote><p>正文引用</p></blockquote><p>新增解释</p>' } });
  assert.equal(planeCommentPreview(raw), '> 正文引用 新增解释');
  assert.equal(planeCommentPreview(JSON.stringify({ event: 'issue_comment', data: { comment_stripped: '只有纯文本的评论' } })), '只有纯文本的评论');
});

test('reply quotes do not consume the new comment preview length', () => {
  const body = '新'.repeat(201);
  const raw = JSON.stringify({ event: 'issue_comment', action: 'created', data: {
    comment_html: `<blockquote data-reply-to="previous-comment"><p>${'旧'.repeat(1000)}</p></blockquote><p>${body}</p>`,
  } });
  assert.equal(planeCommentPreview(raw), '新'.repeat(200) + '…');
});

test('comment previews truncate at 200 user-visible characters without splitting Unicode sequences', async () => {
  const prefix = '中'.repeat(198) + 'e\u0301' + '\u{1F469}\u200D\u{1F4BB}';
  for (const suffix of ['', '多余内容']) {
    const raw = JSON.stringify({ event: 'issue_comment', data: { comment_stripped: prefix + suffix, comment_html: `<p>${prefix + suffix}</p>` } });
    assert.equal(planeCommentPreview(raw), prefix + (suffix ? '…' : ''));
  }
  const longUnicode = '\u{1F469}\u200D\u{1F4BB}'.repeat(201);
  const { client, notices } = loadClient();
  await client.handleNotification(channel, { id: 'unicode-preview', message: JSON.stringify({ event: 'issue_comment', data: { comment_stripped: longUnicode } }) });
  assert.equal(notices[0].body, '\u{1F469}\u200D\u{1F4BB}'.repeat(200) + '…');
  for (const raw of ['invalid', 'null', '{}', JSON.stringify({ event: 'issue', data: { comment_stripped: 'Not a comment event' } }), JSON.stringify({ event: 'issue_comment', data: { comment_html: '<p><br></p>' } })]) {
    assert.equal(planeCommentPreview(raw), null);
  }
});

test('expired attachments remain pending and retry repairs the same local item without new alerts', async () => {
  let expired = true;
  const raw = JSON.stringify(require('./fixtures/plane-comment.json'));
  const { client, state, notices } = loadClient(async () => expired ? new Response('', { status: 410 }) : new Response(raw));
  state.channels.push(channel);
  await client.receiveNotification(channel, { id: 'retry', message: 'You received a file: attachment.json',
    attachment: { url: 'https://ntfy.example/file/comment.json', name: 'attachment.json' },
  });
  const saved = state.notifications[0];
  assert.equal(saved.read, false);
  assert.equal(saved.completedAt, null);
  assert.equal(saved.metadata.plane.attachment.status, 'error');
  assert.match(saved.metadata.plane.attachment.error, /过期/);
  saved.read = true;
  saved.completedAt = 123;
  expired = false;
  await client.retryAttachment(saved.id);
  assert.equal(state.notifications.length, 1);
  assert.equal(state.notifications[0].id, saved.id);
  assert.equal(state.notifications[0].read, true);
  assert.equal(state.notifications[0].completedAt, 123);
  assert.equal(state.notifications[0].metadata.plane.rawPayload, raw);
  assert.equal(state.notifications[0].metadata.plane.attachment.status, 'loaded');
  assert.equal(notices.length, 1);
});

test('cached historical attachment messages are backfilled without duplicating or acknowledging them', async () => {
  const raw = JSON.stringify(require('./fixtures/plane-comment.json'));
  const envelope = { event: 'message', id: 'old-file', message: 'You received a file: attachment.json',
    attachment: { url: 'https://ntfy.example/file/old.json', name: 'attachment.json' },
  };
  const requests = [];
  const { client, state, notices } = loadClient(async url => {
    requests.push(url);
    return new Response(url.includes('/file/') ? raw : JSON.stringify(envelope) + '\n');
  });
  state.notifications.push({ id: 'local-id', ntfyId: 'old-file', channelId: channel.id, type: 'plane',
    read: false, completedAt: null, timestamp: Date.now(), metadata: { plane: { parseError: 'invalid JSON' } },
  });
  await client.startSSEConnection(channel);
  assert.match(requests[0], /since=all/);
  assert.equal(state.notifications.length, 1);
  assert.equal(state.notifications[0].id, 'local-id');
  assert.equal(state.notifications[0].read, false);
  assert.equal(state.notifications[0].metadata.plane.rawPayload, raw);
  assert.equal(notices.length, 0);
});

test('native notification callbacks stay alive until close and clicks do not acknowledge content', async () => {
  const { client, state, nativeNotifications } = loadClient();
  let clicked;
  client.on('notification-clicked', item => { clicked = item.id; });
  await client.handleNotification(channel, { id: 'native', message: JSON.stringify(payload) });
  const saved = structuredClone(state.notifications);
  assert.equal(client.systemNotifications.size, 1);
  nativeNotifications[0].emit('click');
  assert.equal(clicked, saved[0].id);
  assert.deepEqual(state.notifications, saved);
  nativeNotifications[0].emit('close');
  assert.equal(client.systemNotifications.size, 0);
});
