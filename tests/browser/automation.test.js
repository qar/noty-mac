const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { _electron: electron } = require('playwright');

const PROJECT = '12aac5cb-be10-411d-bd5f-729c5fbfe51d';
const TRV = '19aac5cb-be10-411d-bd5f-729c5fbfe51d';
const SENSOR = '24aac5cb-be10-411d-bd5f-729c5fbfe51d';
const USER = '36aac5cb-be10-411d-bd5f-729c5fbfe51d';
const STATE = '54aac5cb-be10-411d-bd5f-729c5fbfe51d';
const LABEL = '94aac5cb-be10-411d-bd5f-729c5fbfe51d';
const PR = 'https://github.com/acme/sensor/pull/42';
const MODEL = 'fixture/provider-model';

test('Plane automation runs in the background and recovers GitHub and Plane writebacks', { timeout: 75_000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'noty-automation-ui-')));
  const directory = path.join(root, 'profile');
  const rules = path.join(directory, 'automations');
  const bin = path.join(root, 'bin');
  const remote = path.join(root, 'remote');
  const repository = path.join(root, 'source');
  const worktrees = path.join(root, 'worktrees');
  const report = path.join(root, 'weekly.md');
  const requestLog = path.join(root, 'github.json');
  let application;
  let configured = false;
  const plane = await planeServer();
  t.after(async () => {
    if (application) await application.close();
    await plane.stop();
    await fs.rm(root, { recursive: true, force: true });
  });
  await Promise.all([fs.mkdir(rules, { recursive: true }), fs.mkdir(bin), fs.writeFile(report, '# Weekly\n\nUser note\n')]);
  const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const runGit = (args, cwd = root) => execFileSync(git, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  runGit(['init', '--bare', remote]);
  runGit(['init', '-b', 'develop', repository]);
  runGit(['config', 'user.name', 'Automation Test'], repository);
  runGit(['config', 'user.email', 'automation@example.test'], repository);
  await fs.writeFile(path.join(repository, 'README.md'), 'sensor');
  runGit(['add', 'README.md'], repository);
  runGit(['commit', '-m', 'initial'], repository);
  runGit(['remote', 'add', 'origin', remote], repository);
  runGit(['push', '-u', 'origin', 'develop'], repository);

  await executable(path.join(bin, 'git'), `#!/bin/bash
if [[ "$1" = remote && "$2" = get-url ]]; then
  printf '%s\\n' 'https://github.com/acme/sensor.git'
else
  exec "$NOTY_TEST_REAL_GIT" "$@"
fi
`);
  await executable(path.join(bin, 'gh'), `#!${process.execPath}
const fs = require('node:fs');
const file = process.env.NOTY_TEST_GITHUB_LOG;
const args = process.argv.slice(2);
const events = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : [];
if (args[0] !== 'pr' || args[args.indexOf('--repo') + 1] !== 'github.com/acme/sensor') process.exit(2);
if (args[1] === 'list') {
  console.log(JSON.stringify(events.length ? [{ url: '${PR}', state: 'OPEN', baseRefName: 'develop',
    headRefName: events[0][events[0].indexOf('--head') + 1], isCrossRepository: false }] : []));
} else if (args[1] === 'create') {
  events.push(args);
  fs.writeFileSync(file, JSON.stringify(events));
  console.error('simulated lost response after PR creation');
  process.exit(1);
} else process.exit(2);
`);
  const agent = path.join(bin, 'test-agent');
  await executable(agent, `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] !== '--model' || process.argv[3] !== '${MODEL}') {
  console.error('The local AI program did not receive the selected model');
  process.exit(2);
}
const prompt = fs.readFileSync(0, 'utf8');
if (prompt === 'Confirm the selected model') {
  console.log(process.argv[3]);
} else if (prompt.includes('NOTY_READY_FOR_PR')) {
  fs.writeFileSync('sensor.js', 'exports.measure = () => 21;\\n');
  console.log('Verified\\nNOTY_READY_FOR_PR');
} else if (prompt.includes('latest progress')) {
  console.log('- TRV: latest progress');
} else {
  console.log('- TRV: first progress');
}
`);

  await fs.writeFile(path.join(rules, 'trv.md'), rule('trv', `    - issue.updated\n    - issue.commented\n  labelId: ${LABEL}`, `reportFile: ${report}`));
  await fs.writeFile(path.join(rules, 'sensor.md'), rule('sensor', `    - issue.assigned\n  assigneeId: ${USER}\n  titleContains: Sensor`, `delivery:
  directory: ${repository}
  githubRepository: acme/sensor
  baseBranch: develop
  stateId: ${STATE}`));
  await fs.writeFile(path.join(directory, 'config.json'), JSON.stringify({
    channels: [{ id: 'plane', name: 'Plane', type: 'plane', url: `${plane.url}/topic`, planeBaseUrl: plane.url,
      planeWorkspaceSlug: 'test', encryptedPlaneApiKey: Buffer.from('fixture-key').toString('base64') }],
    settings: { soundEnabled: false, worktreesDirectory: worktrees },
    desktopWindow: { view: 'notifications', pinned: false },
    localAiPrograms: [{
      id: 'agent', name: 'Test Agent', executable: agent, args: ['--model', '{{model}}'], versionArgs: [],
      enabled: true, promptMode: 'stdin', workingDirectory: '', timeoutMs: 10_000,
      environment: [], proxy: { mode: 'inherit', httpProxy: '', httpsProxy: '', allProxy: '', noProxy: '' },
    }],
  }));
  const launch = async () => {
    application = await electron.launch({
      args: [path.resolve('tests/browser/local-app.cjs'), '--show-main-window'],
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, NOTY_TEST_USER_DATA: directory,
        NOTY_TEST_REAL_GIT: git, NOTY_TEST_GITHUB_LOG: requestLog, NOTY_TEST_PLAIN_SAFE_STORAGE: '1' },
    });
    const page = await application.firstWindow({ timeout: 10_000 });
    await plane.ready();
    if (!configured) {
      await page.getByRole('button', { name: '设置', exact: true }).click();
      await page.getByRole('button', { name: '本地 AI', exact: true }).click();
      await page.getByRole('textbox', { name: '模型（可选）', exact: true }).fill(MODEL);
      await page.getByRole('button', { name: '保存', exact: true }).click();
      await page.getByText('配置已保存', { exact: true }).waitFor();
      const testPanel = page.locator('section.local-ai-test');
      await testPanel.locator('textarea').fill('Confirm the selected model');
      await testPanel.getByRole('button', { name: '运行测试', exact: true }).click();
      await testPanel.getByText('退出码 0', { exact: true }).waitFor();
      assert.equal((await testPanel.getByRole('tabpanel').textContent()).trim(), MODEL);
      await page.getByRole('button', { name: '返回总览', exact: true }).click();
      configured = true;
    }
    const programs = await page.evaluate(() => window.api.localAi.list());
    assert.equal(programs.find(program => program.id === 'agent').model, MODEL);
    await page.getByRole('button', { name: '事件自动化', exact: true }).click();
    await page.getByText('已启用', { exact: true }).first().waitFor();
    return page;
  };
  let page = await launch();
  plane.send('old', issueEvent(TRV, 'TRV', { field: 'name', new_value: 'old progress' }), Date.now() - 120_000);
  const update = issueEvent(TRV, 'TRV', { field: 'name', new_value: 'first progress' });
  plane.send('trv-start', update);
  plane.send('trv-retry', update);
  await waitForRun(page, 'TRV', 'completed');
  assert.match(await fs.readFile(report, 'utf8'), /User note[\s\S]*TRV: first progress/);
  plane.send('trv-comment', { event: 'issue_comment', action: 'created', workspace_slug: 'test',
    data: { id: 'comment-1', issue: TRV, project: PROJECT, comment_stripped: 'latest progress' } });
  await waitForRuns(page, runs => runs.filter(run => run.input.title === 'TRV' && run.status === 'completed').length === 2);
  const updated = await fs.readFile(report, 'utf8');
  assert.match(updated, /User note[\s\S]*TRV: latest progress/);
  assert.equal(updated.match(/:start -->/g).length, 1);

  plane.send('sensor-unrelated', issueEvent(SENSOR, 'Sensor', { field: 'state' }));
  plane.send('sensor-assigned', issueEvent(SENSOR, 'Sensor', { field: 'assignees', new_identifier: USER }));
  plane.send('sensor-assigned-again', issueEvent(SENSOR, 'Sensor', { field: 'assignees', new_identifier: USER }));
  await waitForRun(page, 'Sensor', 'failed', 'pull-request');
  await page.getByText('当前没有正在处理的工单', { exact: true }).waitFor();
  await application.close();
  application = null;
  page = await launch();
  await page.locator('.workflow-run-link').filter({ hasText: 'Sensor' }).click();
  await page.getByRole('button', { name: '重试失败步骤' }).click();
  await waitForRun(page, 'Sensor', 'failed', 'comment');
  await page.getByRole('button', { name: '重试失败步骤' }).click();
  const result = await waitForRun(page, 'Sensor', 'completed');
  assert.equal(result.tasks['pull-request'].evidence, PR);
  assert.equal(result.tasks.agent.attempts.length, 1);
  assert.equal(plane.comments.length, 1);
  assert.equal(plane.state, STATE);
  const prRequests = JSON.parse(await fs.readFile(requestLog, 'utf8'));
  assert.equal(prRequests.length, 1);
  assert.match(prRequests[0][prRequests[0].indexOf('--body') + 1], /Plane: http:\/\/127.0.0.1[\s\S]*Verified/);
  assert.equal((await fs.readdir(worktrees)).length, 1);
  assert.equal(await fs.readFile(path.join(result.contexts[0].directory, 'sensor.js'), 'utf8'), 'exports.measure = () => 21;\n');
  assert.equal(runGit(['status', '--porcelain'], repository), '');
  assert.equal(runGit(['--git-dir', remote, 'show', `${result.contexts[0].branch}:sensor.js`]), 'exports.measure = () => 21;\n');
  const finalRuns = await page.evaluate(async () => (await window.api.workflow.snapshot()).runs);
  assert.equal(finalRuns.length, 3);
});

function rule(id, events, action) {
  return `---
id: ${id}
name: ${id}
enabled: true
agent: Test Agent
when:
  workspace: test
  projectId: ${PROJECT}
  events:
${events}
${action}
---
Process this Plane issue.
`;
}

function issueEvent(id, name, activity) {
  return {
    event: 'issue', action: 'updated', workspace_slug: 'test', activity,
    data: { id, name, project: PROJECT, assignees: [{ id: USER }], labels: id === TRV ? [{ id: LABEL }] : [] },
  };
}

async function executable(file, source) {
  await fs.writeFile(file, source, { mode: 0o755 });
}

async function waitForRun(page, title, status, failedTask) {
  return waitForRuns(page, runs => {
    const run = runs.find(candidate => candidate.input.title === title);
    return run && (failedTask ? run.tasks[failedTask]?.status === status : run.status === status) ? run : false;
  });
}

async function waitForRuns(page, match) {
  const deadline = Date.now() + 10_000;
  let runs;
  do {
    runs = (await page.evaluate(() => window.api.workflow.snapshot())).runs;
    const result = match(runs);
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  const states = runs.map(run => [run.input.title, run.status, Object.values(run.tasks).map(task => [
    task.taskId, task.status, task.attempts.at(-1)?.error,
  ])]);
  assert.fail(`Unexpected workflow state: ${JSON.stringify(states)}`);
}

async function planeServer() {
  let stream;
  let waiting;
  let state = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const comments = [];
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/topic/json') {
      stream = response;
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      response.flushHeaders();
      response.on('close', () => { if (stream === response) stream = undefined; });
      waiting?.();
      return;
    }
    const expected = `/api/v1/workspaces/test/projects/${PROJECT}/issues/`;
    if (!url.pathname.startsWith(expected) || request.headers['x-api-key'] !== 'fixture-key') {
      response.writeHead(404).end();
      return;
    }
    const [id, suffix] = url.pathname.slice(expected.length).split('/');
    const json = (value, status = 200) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (request.method === 'GET' && suffix === 'comments') return json({ results: comments, next_page_results: false });
    if (request.method === 'GET') return json({ id, name: id === TRV ? 'TRV' : 'Sensor',
      description_html: '<p>Implement sensor measurements.</p>', labels: id === TRV ? [LABEL] : [], assignees: [USER], state });
    const parts = [];
    for await (const part of request) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts));
    if (request.method === 'POST' && suffix === 'comments') {
      comments.push(body);
      return json({ error: 'simulated lost response after comment creation' }, 503);
    }
    if (request.method === 'PATCH' && !suffix) {
      state = body.state;
      return json({ id, state });
    }
    response.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    comments,
    get state() { return state; },
    ready: () => stream ? Promise.resolve() : new Promise(resolve => { waiting = resolve; }),
    send: (id, data, time = Date.now()) => stream.write(JSON.stringify({ event: 'message', id, time, message: JSON.stringify(data) }) + '\n'),
    stop: () => new Promise(resolve => { stream?.end(); server.close(resolve); server.closeAllConnections(); }),
  };
}
