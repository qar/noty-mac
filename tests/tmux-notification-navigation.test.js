const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function navigation({ project = 'noty-mac', root = '/work/noty-mac', gitFails = false, nonGit = false, sourceProject, directoryChanges = false, tmuxUnavailable = false, codexSource, codexSourceChanges = false, onSource, paneSnapshot,
  target = '%31', branch, currentBranch = branch, duplicateAgent = false, unrelatedAgentOutsideGit = false, branchChanges = false, staleTarget = false, browserFails = false, onOpen } = {}) {
  const state = { notifications: [{ id: 'one', channelId: 'ai', title: 'Codex update', read: false, message: 'Done',
    metadata: { ...(target || sourceProject ? { tmux: { ...(target ? { target } : {}), ...(sourceProject ? { sourceProject } : {}) } } : {}),
      ...(project ? { project: { name: project, branch } } : {}),
      ...(codexSource ? { agent: { threadId: '22222222-2222-4222-8222-222222222222' } } : {}) } }] };
  const commands = [];
  const handlers = new Map();
  const trayMessages = [], desktopMessages = [];
  const notificationWindow = messages => ({ isDestroyed: () => false, webContents: { send: (...args) => messages.push(args) } });
  let branchReads = 0;
  let directoryReads = 0;
  let sourceReads = 0;
  const sourceThreads = [];
  const context = {
    module: { exports: {} }, __dirname: '/app/dist/main', process, console, setTimeout,
    database: require('./helpers/notification-repository')(state),
    require(name) {
      if (name === 'electron') return {
        app: { on() {}, whenReady: () => new Promise(() => {}) },
        ipcMain: { handle: (name, fn) => handlers.set(name, fn), on() {} },
        shell: { openExternal: async () => { if (browserFails) throw new Error('Browser failed'); onOpen?.(state); } },
      };
      if (name === 'child_process') return { execFile(file, args, options, callback) {
        commands.push([file, ...args]);
        if (file === '/bin/ps') return callback(null, `100 1 /bin/zsh\n101 100 codex\n200 1 /bin/zsh\n${duplicateAgent || unrelatedAgentOutsideGit ? '201 200 codex' : ''}`);
        if (args[0] === 'list-panes') return callback(tmuxUnavailable ? new Error('No tmux server') : null,
          args.at(-1).includes('#{pane_pid}') ? '%89\t100\thl-test-reports\tmain\t0\n%90\t200\thl-test-reports\tmain\t1\n' : '%31\thl-sensor\n%48\tnoty-mac\n');
        if (file.endsWith('git') && nonGit) return callback(new Error('Git failed'), '',
          gitFails ? 'fatal: detected dubious ownership in repository' : 'fatal: not a git repository (or any of the parent directories): .git');
        if (file.endsWith('git')) return callback(gitFails || args[1] === '/work/no-repository' ? new Error('Not a repository') : null,
          `${args.includes('branch') ? (branchChanges && branchReads++ > 0 ? 'changed' : currentBranch) : args[1] === '/work/reused' ? '/work/reused' : root}\n`);
        if (args[0] === 'display-message') {
          if (staleTarget === 'missing' && args.includes(target)) return callback(new Error('Pane does not exist'));
          if (args.at(-1).startsWith('#{pane_id}\t#{session_id}')) return callback(null, paneSnapshot || '');
          if (unrelatedAgentOutsideGit && args.includes('%90') && args.at(-1) === '#{pane_current_path}') return callback(null, '/work/no-repository\n');
          const value = args.at(-1) === '#{pane_current_path}' ? (staleTarget && args.includes(target) ? '/work/reused'
            : nonGit ? (directoryChanges && directoryReads++ > 0 ? `/other/${project || sourceProject}` : root) : `${root}/src`)
            : args.at(-1) === '#S' ? 'session' : 'session:1';
          return callback(null, `${value}\n`);
        }
        if (args[0] === 'list-clients') return callback(null, '/dev/ttys001\tsession\txterm-kitty\t123\n');
        return callback(null, '');
      } };
      if (name === './store') return { get: key => structuredClone(state[key]), set: (key, value) => { state[key] = value; } };
      if (name === './notification-core') return require('../dist/main/notification-core');
      if (name === './notification-groups') return require('../dist/main/notification-groups');
      if (name === './tmux-notification-target') return require('../dist/main/tmux-notification-target');
      if (name === './codex-tmux-source') return {
        sameCodexSource: require('../dist/main/codex-tmux-source').sameCodexSource,
        resolveCodexThreadSource: async threadId => {
          sourceReads++;
          sourceThreads.push(threadId);
          await onSource?.(state);
          return codexSourceChanges && sourceReads > 1 ? { ...codexSource, clientPid: 9999 } : codexSource;
        },
      };
      if (name === './tmux-workspace') return require('../dist/main/tmux-workspace');
      if (name === './window') return { getWindow: () => notificationWindow(trayMessages) };
      if (name === './main-window') return { getMainWindow: () => notificationWindow(desktopMessages) };
      if (name.startsWith('./')) return {};
      return require(name);
    },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../dist/main/index'), 'utf8') + '\nnotificationDatabase = database; updateTrayIcon = async () => {}; setupIPC();', context);
  return { commands, state, handlers, trayMessages, desktopMessages, jump: (options) => handlers.get('jump-to-notification-target')({}, 'one', options),
    enrich: () => context.enrichNotificationSource(state.notifications[0]),
    discardFocused: () => context.discardFocusedCodexNotification(state.notifications[0]),
    sourceQueries: () => sourceReads,
    sourceThreads,
    notifications: () => handlers.get('get-notifications')() };
}

const boundSource = { target: '%90', panePid: 200, clientPid: 201, serverPid: 999, port: 55467,
  threadId: '22222222-2222-4222-8222-222222222222', session: 'source-session' };

test('a Codex reminder is suppressed only for the verified source and recorded foreground workspace', async () => {
  const focus = { serverId: '51:123', sessionId: '$4' };
  const setup = (source, snapshot) => {
    const app = navigation({ codexSource: source, paneSnapshot: snapshot });
    app.state.notifications[0].metadata.tmuxFocus = focus;
    return app;
  };
  assert.equal(await setup(boundSource, '%90\t$4\t1\t2\t51:123\t200').discardFocused(), true);
  assert.equal(await setup(boundSource, '%90\t$5\t1\t2\t51:123\t200').discardFocused(), false);
  assert.equal(await setup(boundSource, '%90\t$4\t1\t2\t88:345\t200').discardFocused(), false);
  assert.equal(await setup(boundSource, '%90\t$4\t1\t2\t51:123\t201').discardFocused(), false);
  assert.equal(await setup({ reason: 'source_unavailable' }, '%90\t$4\t1\t2\t51:123\t200').discardFocused(), false);
});

test('a thread binding selects its own client even when the checkout and stored target are ambiguous', async () => {
  const app = navigation({ codexSource: boundSource, duplicateAgent: true });
  assert.equal((await app.jump()).success, true);
  assert.ok(app.commands.some(command => command.includes('select-pane') && command.includes('%90')));
  assert.equal(app.commands.some(command => command.includes('select-pane') && command.includes('%31')), false);
  assert.equal(app.state.notifications[0].metadata.tmux.target, '%90');
  assert.equal(app.state.notifications[0].read, true);
});

test('a verified thread client takes precedence over a temporary review checkout label', async () => {
  const app = navigation({ project: 'review-checkout', root: '/work/original', codexSource: boundSource, duplicateAgent: true });
  assert.equal((await app.jump()).success, true);
  assert.equal(app.state.notifications[0].metadata.project.name, 'review-checkout');
  assert.equal(app.state.notifications[0].metadata.tmux.sourceProject, 'original');
});

test('a changed or unavailable thread client never falls back to a matching project pane', async () => {
  for (const options of [{ codexSource: { reason: 'source_unavailable' } }, { codexSource: boundSource, codexSourceChanges: true }]) {
    const app = navigation(options);
    const result = await app.jump();
    assert.equal(result.success, false);
    assert.equal(app.commands.some(command => command.includes('select-pane') || command[0] === '/usr/bin/open'), false);
    assert.equal(app.state.notifications[0].read, false);
  }
});

test('local source enrichment preserves content, concurrent acknowledgement and later arrivals', async () => {
  const app = navigation({ codexSource: boundSource, onSource: state => {
    state.notifications[0].read = true;
    state.notifications.push({ id: 'arrived-later', title: 'Later', message: 'Preserved', read: false });
  } });
  const message = app.state.notifications[0].message;
  assert.equal(await app.enrich(), true);
  assert.equal(app.state.notifications[0].metadata.tmux.target, '%90');
  assert.equal(app.state.notifications[0].metadata.agent.sourceThreadId, boundSource.threadId);
  assert.equal(app.state.notifications[0].read, true);
  assert.equal(app.state.notifications[0].message, message);
  assert.equal(app.state.notifications[1].message, 'Preserved');
  assert.equal(app.state.notifications[1].read, false);
});

test('simultaneous arrivals share source discovery while every click verifies it afresh', async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const app = navigation({ codexSource: boundSource, onSource: () => pending });
  const first = app.enrich();
  const second = app.enrich();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.sourceQueries(), 1);
  release();
  await Promise.all([first, second]);
  assert.equal((await app.jump()).success, true);
  assert.equal(app.sourceQueries(), 3);
});

test('a previously verified source cannot silently revert to directory-based routing', async () => {
  for (const field of ['sourceThreadId', 'originThreadId']) {
    const app = navigation({ codexSource: { reason: 'unsupported' }, branch: 'main', target: field === 'originThreadId' ? null : '%31' });
    app.state.notifications[0].metadata.agent[field] = boundSource.threadId;
    assert.equal((await app.jump()).reason, 'source_project_unverified');
    assert.equal(app.state.notifications[0].read, false);
    assert.equal(app.commands.some(command => command.includes('select-pane')), false);
  }
});

test('saved origin threads remain usable when the publishing child is already gone', async () => {
  const app = navigation({ codexSource: boundSource });
  app.state.notifications[0].metadata.agent.threadId = '33333333-3333-4333-8333-333333333333';
  app.state.notifications[0].metadata.agent.originThreadId = boundSource.threadId;
  assert.equal((await app.jump()).success, true);
  assert.deepEqual(app.sourceThreads, [boundSource.threadId, boundSource.threadId]);
});

test('navigation, dismissal and restore update both reminder windows from the same store', async () => {
  const app = navigation();
  assert.equal((await app.jump()).success, true);
  assert.equal(app.state.notifications[0].read, true);
  await app.handlers.get('set-notifications-dismissed')({}, ['one'], false);
  assert.equal(app.state.notifications[0].read, false);
  await app.handlers.get('mark-as-read')({}, 'one');
  assert.equal(app.state.notifications[0].read, true);
  assert.deepEqual(app.trayMessages, [['notifications-updated'], ['notifications-updated'], ['notifications-updated']]);
  assert.deepEqual(app.desktopMessages, app.trayMessages);
});

test('Plane navigation acknowledges only requested messages from the same task and preserves later arrivals', async () => {
  const app = navigation({ onOpen: state => state.notifications.push({ ...state.notifications[0], id: 'arrived-during-open' }) });
  const item = { id: 'one', type: 'plane', channelId: 'plane', read: false, metadata: { plane: {
    issueId: 'issue-a', workspaceSlug: 'rti-tek', url: 'https://example.com/rti-tek/browse/TRV-1/',
  } } };
  app.state.notifications = [item, { ...item, id: 'same' }, { ...item, id: 'not-requested' },
    { ...item, id: 'other', metadata: { plane: { ...item.metadata.plane, issueId: 'issue-b' } } },
    { ...item, id: 'channel', channelId: 'other', metadata: { plane: { ...item.metadata.plane, url: 'https://other.example/rti-tek/browse/TRV-1/' } } }];
  assert.equal((await app.jump({ notificationIds: ['one', 'same', 'other', 'channel'] })).success, true);
  assert.deepEqual(app.state.notifications.filter(item => item.read).map(item => item.id), ['one', 'same']);
});

test('failed Plane navigation retains every message in the group', async () => {
  const app = navigation({ browserFails: true });
  const item = { id: 'one', type: 'plane', channelId: 'plane', read: false, metadata: { plane: {
    issueId: 'issue-a', workspaceSlug: 'rti-tek', url: 'https://example.com/rti-tek/browse/TRV-1/',
  } } };
  app.state.notifications = [item, { ...item, id: 'same' }];
  assert.equal((await app.jump({ notificationIds: ['one', 'same'] })).success, false);
  assert.ok(app.state.notifications.every(item => !item.read && !item.completedAt));
});

test('a historical targetless reminder recovers the unique matching project and branch agent', async () => {
  const app = navigation({ project: 'hl-test-reports', root: '/work/hl-test-reports', branch: 'hl-test-reports', target: null });
  app.state.notifications.push({ ...app.state.notifications[0], id: 'other' });
  const result = await app.jump({ notificationIds: ['one', 'other'] });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.ok(app.commands.some(command => command.includes('select-pane') && command.includes('%89')));
  assert.equal(app.state.notifications[0].read, true);
  assert.equal(app.state.notifications[1].read, false);
});

test('target recovery never guesses between multiple agents in the same checkout', async () => {
  const app = navigation({ project: 'hl-test-reports', root: '/work/hl-test-reports', branch: 'hl-test-reports', target: null, duplicateAgent: true });
  assert.equal((await app.jump()).reason, 'source_ambiguous');
  assert.equal(app.commands.some(command => command.includes('select-pane') || command[0] === '/usr/bin/open'), false);
  assert.equal(app.state.notifications[0].read, false);
});

test('a targetless reminder follows the unique source agent after a branch switch', async () => {
  for (const unrelatedAgentOutsideGit of [false, true]) {
    const app = navigation({ project: 'closureapp-ios', root: '/work/closureapp-ios', branch: 'release/0.0.1', currentBranch: 'fix/p0-untagged-albums', target: null, unrelatedAgentOutsideGit });
    const result = await app.jump();
    assert.equal(result.success, true, JSON.stringify(result));
    assert.ok(app.commands.some(command => command.includes('select-pane') && command.includes('%89')));
    assert.equal(app.state.notifications[0].read, true);
  }
});

test('cross-branch recovery keeps reminders when agent selection is ambiguous or the checkout changes', async () => {
  for (const options of [{ duplicateAgent: true }, { branchChanges: true }]) {
    const app = navigation({ project: 'closureapp-ios', root: '/work/closureapp-ios', branch: 'release/0.0.1', currentBranch: 'fix/p0-untagged-albums', target: null, ...options });
    const result = await app.jump();
    assert.equal(result.success, false);
    assert.equal(result.reason, options.duplicateAgent ? 'source_ambiguous' : 'source_project_unverified');
    assert.equal(app.state.notifications[0].read, false);
    assert.equal(app.commands.some(command => command.includes('select-pane') || command[0] === '/usr/bin/open'), false);
  }
});

test('a pane ID reused after tmux restart recovers the unique verified source', async () => {
  for (const staleTarget of [true, 'missing']) {
    const app = navigation({ project: 'noty-mac', root: '/work/noty-mac', branch: 'main', staleTarget });
    assert.equal((await app.jump()).success, true);
    assert.ok(app.commands.some(c => c.includes('select-pane') && c.includes('%89')));
    assert.ok(!app.commands.some(c => c.includes('select-pane') && c.includes('%31')));
    assert.equal(app.state.notifications[0].read, true);
  }
});

test('restart recovery uses the source project instead of the child worktree and branch', async () => {
  const app = navigation({ project: 'rtm-trv-1038', root: '/work/hl-trv-app', branch: 'main', staleTarget: true });
  app.state.notifications[0].metadata.tmux.sourceProject = 'hl-trv-app';
  app.state.notifications[0].metadata.project.branch = 'bugfix/offline';
  assert.equal((await app.jump()).success, true);
  assert.ok(app.commands.some(c => c.includes('select-pane') && c.includes('%89')));
});

test('a recovered pane is revalidated before navigation if its checkout changes', async () => {
  const app = navigation({ project: 'hl-test-reports', root: '/work/hl-test-reports', branch: 'hl-test-reports', target: null, branchChanges: true });
  assert.equal((await app.jump()).reason, 'source_project_unverified');
  assert.equal(app.state.notifications[0].read, false);
  assert.equal(app.commands.some(command => command.includes('select-pane')), false);
});

test('missing source details or an offline tmux server return explicit failure and retain the reminder', async () => {
  for (const options of [{ target: null }, { target: null, branch: 'main', tmuxUnavailable: true }]) {
    const app = navigation(options);
    const result = await app.jump();
    assert.equal(result.success, false);
    assert.ok(result.reason);
    assert.equal(app.state.notifications[0].read, false);
  }
});

test('historical notifications with a wrong project target neither switch panes nor dismiss', async () => {
  const app = navigation({ project: 'app', root: '/work/hl-sensor' });
  const result = await app.jump();
  assert.equal(result.success, false);
  assert.equal(result.reason, 'source_project_mismatch');
  assert.equal(app.commands.some(command => command.includes('switch-client') || command[0] === '/usr/bin/open'), false);
  assert.equal(app.state.notifications[0].read, false);
});

test('matching project targets navigate successfully and dismiss the reminder', async () => {
  const app = navigation();
  assert.equal((await app.jump()).success, true);
  assert.ok(app.commands.some(command => command.includes('select-pane') && command.includes('%31')));
  assert.equal(app.state.notifications[0].read, true);
});

test('review reminders validate the terminal source separately from the reviewed project', async () => {
  const app = navigation({ project: 'rtm-review-283', root: '/work/hl-trv-app', target: '%34' });
  app.state.notifications[0].metadata.tmux.sourceProject = 'hl-trv-app';
  const result = await app.jump();
  assert.equal(result.success, true, JSON.stringify(result));
  assert.ok(app.commands.some(command => command.includes('select-pane') && command.includes('%34')));
  assert.equal(app.state.notifications[0].metadata.project.name, 'rtm-review-283');
  assert.equal(app.state.notifications[0].read, true);
});

test('source-project metadata cannot dismiss a different source or jump to a reused pane', async () => {
  const app = navigation({ project: 'rtm-review-283', root: '/work/hl-trv-app', target: '%34' });
  app.state.notifications[0].metadata.tmux.sourceProject = 'hl-trv-app';
  const other = structuredClone(app.state.notifications[0]);
  other.id = 'other';
  other.metadata.tmux.sourceProject = 'different';
  app.state.notifications.push(other);
  assert.equal((await app.jump({ notificationIds: ['one', 'other'] })).success, true);
  assert.equal(app.state.notifications[1].read, false);

  const reused = navigation({ project: 'rtm-review-283', root: '/work/rtm-review-283', target: '%34' });
  reused.state.notifications[0].metadata.tmux.sourceProject = 'hl-trv-app';
  assert.equal((await reused.jump()).reason, 'source_unavailable');
  assert.equal(reused.state.notifications[0].read, false);
  assert.equal(reused.commands.some(c => c.includes('select-pane')), false);
});

test('legacy targets without project metadata remain jumpable', async () => {
  const app = navigation({ project: null });
  assert.equal((await app.jump()).success, true);
  assert.equal(app.commands.some(command => command[0].endsWith('git')), false);
});

test('an unavailable source checkout preserves the reminder without opening a terminal', async () => {
  const app = navigation({ gitFails: true });
  assert.equal((await app.jump()).reason, 'source_project_unverified');
  assert.equal(app.state.notifications[0].read, false);
  assert.equal(app.commands.some(command => command[0] === '/usr/bin/open'), false);
});

test('a notification from a non-Git source directory navigates to its exact pane', async () => {
  const app = navigation({ project: null, sourceProject: 'otm-bridge', root: '/work/otm-bridge', target: '%26', nonGit: true, duplicateAgent: true });
  const result = await app.jump();
  assert.equal(result.success, true, JSON.stringify(result));
  assert.ok(app.commands.some(command => command.includes('select-pane') && command.includes('%26')));
  assert.equal(app.commands.some(command => command.includes('list-panes')), false);
  assert.equal(app.state.notifications[0].read, true);
});

test('a non-Git source directory recovers only a unique source pane', async () => {
  for (const staleTarget of ['missing', true]) {
    const app = navigation({ project: null, sourceProject: 'otm-bridge', root: '/work/otm-bridge', nonGit: true, staleTarget });
    const result = await app.jump();
    assert.equal(result.success, true, JSON.stringify(result));
    assert.ok(app.commands.some(command => command.includes('select-pane') && command.includes('%89')));
    assert.equal(app.commands.some(command => command.includes('select-pane') && command.includes('%31')), false);
    assert.equal(app.state.notifications[0].read, true);
  }
});

test('non-Git source validation retains reminders on ambiguity, Git errors or a directory change', async () => {
  for (const options of [
    { target: null, duplicateAgent: true, reason: 'source_ambiguous' },
    { gitFails: true, reason: 'source_project_unverified' },
    { directoryChanges: true, reason: 'source_project_unverified' },
    { target: null, directoryChanges: true, reason: 'source_project_unverified' },
    { root: '/work/unrelated', reason: 'source_unavailable' },
  ]) {
    const app = navigation({ project: null, sourceProject: 'otm-bridge', root: '/work/otm-bridge', nonGit: true, ...options });
    const result = await app.jump();
    assert.equal(result.success, false, JSON.stringify(options));
    assert.equal(result.reason, options.reason, JSON.stringify(options));
    assert.equal(app.commands.some(command => command.includes('select-pane') || command[0] === '/usr/bin/open'), false);
    assert.equal(app.state.notifications[0].read, false);
  }
});

test('a legacy Git project name alone does not authorize a non-Git directory', async () => {
  const app = navigation({ project: 'otm-bridge', root: '/work/otm-bridge', nonGit: true });
  assert.equal((await app.jump()).reason, 'source_project_unverified');
  assert.equal(app.commands.some(command => command.includes('select-pane') || command[0] === '/usr/bin/open'), false);
  assert.equal(app.state.notifications[0].read, false);
});

test('successful navigation never dismisses another project sharing a corrupted target', async () => {
  const app = navigation();
  app.state.notifications.push({ ...app.state.notifications[0], id: 'other',
    metadata: { tmux: { target: '%31' }, project: { name: 'other-project' } } });
  assert.equal((await app.jump({ notificationIds: ['one', 'other'] })).success, true);
  assert.equal(app.state.notifications[0].read, true);
  assert.equal(app.state.notifications[1].read, false);
});

test('notification display resolves session names without changing stored routing, content or state', async () => {
  const app = navigation();
  app.state.notifications[0].message = 'tmux: %31\nOriginal content';
  app.state.notifications.push({ id: 'legacy', message: 'tmux: %48\nLegacy content', read: false });
  const original = structuredClone(app.state.notifications);
  const items = await app.notifications();
  assert.equal(items[0].metadata.tmux.session, 'hl-sensor');
  assert.equal(items[0].metadata.tmux.target, '%31');
  assert.equal(items[0].message, original[0].message);
  assert.equal(items[1].metadata.tmux.session, 'noty-mac');
  assert.deepEqual(app.state.notifications, original);
  assert.equal(app.commands.filter(command => command.includes('list-panes')).length, 1);
});

test('notification display remains available when tmux is stopped', async () => {
  const app = navigation({ tmuxUnavailable: true });
  app.state.notifications[0].metadata.tmux.session = 'known-session';
  const [item] = await app.notifications();
  assert.equal(item.metadata.tmux.session, 'known-session');
  assert.equal(item.metadata.tmux.target, '%31');
  assert.equal(item.read, false);
});
