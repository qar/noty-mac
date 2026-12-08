const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { _electron: electron } = require('playwright');

const PROJECT = '7e3466ae-fa12-4e68-8a68-ffa4cc9bf540';
const OTHER_PROJECT = 'ffcc5b40-f862-4f19-862b-db8c3d4df6c2';
const ISSUE = '0f6b44c3-d215-4597-ad5c-e69b6b4bb1b0';

test('rules created in the form send matching Plane and ntfy project events to the selected programs', { timeout: 50_000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'noty-event-rules-')));
  const profile = path.join(root, 'profile');
  const projects = path.join(root, 'projects');
  const repository = path.join(projects, 'sensor');
  const worktrees = path.join(root, 'worktrees');
  const agent = path.join(root, 'agent.cjs');
  const log = path.join(root, 'agents.jsonl');
  const source = await notificationServer();
  let application;
  t.after(async () => {
    if (application) await application.close();
    await source.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.mkdir(profile);
  await fs.mkdir(repository, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', repository]);
  execFileSync('git', ['-C', repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-m', 'initial'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const commit = execFileSync('git', ['-C', repository, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  await fs.writeFile(agent, `const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
fs.appendFileSync(process.env.NOTY_RULE_TEST_LOG, JSON.stringify({ argv: process.argv.slice(2), prompt, cwd: process.cwd() }) + '\\n');
`);
  const program = id => ({
    id, name: id, executable: process.execPath, args: [agent, id], enabled: true, versionArgs: [],
    promptMode: 'stdin', workingDirectory: root, timeoutMs: 10_000, environment: [],
    proxy: { mode: 'none', httpProxy: '', httpsProxy: '', allProxy: '', noProxy: '' },
  });
  await fs.writeFile(path.join(profile, 'config.json'), JSON.stringify({
    settings: { projectsDirectory: projects, worktreesDirectory: worktrees, soundEnabled: false },
    localAiPrograms: [program('Plane Agent'), program('ntfy Agent')],
    channels: [
      { id: 'plane', name: 'Plane fixtures', type: 'plane', url: `${source.url}/plane`, planeBaseUrl: source.url, planeWorkspaceSlug: 'test' },
      { id: 'ntfy', name: 'ntfy fixtures', type: 'tmux-agent', url: `${source.url}/ntfy` },
    ],
  }));
  application = await electron.launch({
    args: [path.resolve('tests/browser/local-app.cjs'), '--show-main-window'],
    env: { ...process.env, NOTY_TEST_USER_DATA: profile, NOTY_RULE_TEST_LOG: log },
  });
  const page = await application.firstWindow({ timeout: 10_000 });
  page.setDefaultTimeout(6_000);
  await source.ready();
  source.send('plane', 'sample', planeData('created', PROJECT, 'Previous sensor task'));
  await page.getByRole('button', { name: '事件自动化', exact: true }).click();
  const createRule = async ({ title, channel, project, programName, prompt, repositoryPath, args, event }) => {
    await page.getByRole('button', { name: '新建规则', exact: true }).click();
    await page.getByLabel('规则名称').fill(title);
    await page.getByLabel('通知来源').selectOption(channel);
    if (channel === 'plane') {
      await page.getByRole('combobox', { name: '项目', exact: true }).selectOption({ label: project });
    } else {
      await page.getByLabel('项目', { exact: true }).fill(project);
    }
    if (event) await page.getByLabel('工单事件').selectOption(event);
    await page.getByRole('combobox', { name: '本地 AI 程序', exact: true }).selectOption(programName);
    if (repositoryPath) await page.getByLabel('Git 仓库（可选）').selectOption(repositoryPath);
    await page.getByLabel('提示词', { exact: true }).fill(prompt);
    if (args) {
      await page.getByText('运行参数（可选）', { exact: true }).click();
      await page.getByLabel('每行一项参数').fill(args);
    }
    await page.getByRole('button', { name: '保存规则', exact: true }).click();
    await page.getByText(title, { exact: true }).waitFor();
  };
  await createRule({
    title: 'Route Plane', channel: 'plane', project: 'Sensor team', programName: 'Plane Agent',
    prompt: 'Use the Plane instructions.', repositoryPath: repository, event: 'issue.updated',
  });
  await createRule({
    title: 'Route ntfy', channel: 'ntfy', project: 'sensor', programName: 'ntfy Agent',
    prompt: 'Use the ntfy instructions.', args: `${agent}\n--selected\nntfy`,
  });
  source.send('plane', 'wrong-event', planeData('created', PROJECT, 'Wrong event'));
  source.send('plane', 'wrong-project', planeData('updated', OTHER_PROJECT, 'Other Plane project'));
  source.send('plane', 'plane-match', planeData('updated', PROJECT, 'Selected Plane task'));
  source.send('ntfy', 'wrong-ntfy', { title: 'sensor mention', message: '📂 another-project\nOther ntfy project' });
  const selected = { title: 'Selected alert', message: '📂 sensor (main)\nSelected ntfy body' };
  source.send('ntfy', 'ntfy-match', selected);
  source.send('ntfy', 'ntfy-match', selected);
  source.send('ntfy', 'plain-ntfy-match', { title: 'sensor update', message: 'Plain ntfy body' });
  const runs = await waitForRuns(page, 3);
  assert.equal(runs.length, 3);
  const calls = (await fs.readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const planeCall = calls.find(call => call.prompt.includes('Use the Plane instructions.'));
  assert.deepEqual(planeCall.argv, ['Plane Agent']);
  assert.match(planeCall.prompt, /Selected Plane task/);
  assert.ok(planeCall.cwd.startsWith(`${worktrees}${path.sep}`));
  assert.equal(execFileSync('git', ['-C', planeCall.cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), commit);
  const ntfyCall = calls.find(call => call.prompt.includes('Use the ntfy instructions.'));
  assert.deepEqual(ntfyCall.argv, ['--selected', 'ntfy']);
  assert.match(ntfyCall.prompt, /Selected ntfy body/);
  assert.equal(ntfyCall.cwd, root);
  assert.ok(calls.some(call => call.prompt.includes('Plain ntfy body')));
  await assert.rejects(page.evaluate(directory => window.api.automation.saveRule({
    name: 'Invalid repository', enabled: true, channelId: 'plane', project: '7e3466ae-fa12-4e68-8a68-ffa4cc9bf540',
    events: [], agentId: 'Plane Agent', repository: directory, instructions: 'Use the selected directory.',
  }), profile), /含有指定基线提交的 Git 仓库/);
  const row = page.locator('.workflow-rule-list li').filter({ hasText: 'Route ntfy' });
  await row.getByRole('button', { name: '编辑', exact: true }).click();
  assert.equal(await page.getByLabel('每行一项参数').inputValue(), `${agent}\n--selected\nntfy`);
  await page.getByRole('checkbox', { name: '启用', exact: true }).uncheck();
  await page.getByRole('button', { name: '保存规则', exact: true }).click();
  await row.getByText('已停用', { exact: true }).waitFor();
  source.send('ntfy', 'disabled', { title: 'sensor disabled', message: 'Must not launch' });
  const received = await page.evaluate(async () => {
    const deadline = Date.now() + 4000;
    do {
      if ((await window.api.getNotifications()).some(item => item.ntfyId === 'disabled')) return true;
      await new Promise(resolve => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    return false;
  });
  assert.equal(received, true);
  assert.equal((await page.evaluate(() => window.api.workflow.snapshot())).runs.length, 3);
});

function planeData(action, project, name) {
  return { message: JSON.stringify({
    event: 'issue', action, workspace_slug: 'test',
    data: { id: ISSUE, project: { id: project, name: 'Sensor team' }, name, description_stripped: 'Plane task body' },
  }) };
}

async function waitForRuns(page, count) {
  const deadline = Date.now() + 8_000;
  let runs;
  do {
    runs = (await page.evaluate(() => window.api.workflow.snapshot())).runs;
    if (runs.filter(run => run.status === 'completed').length >= count) return runs;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  assert.fail(JSON.stringify(runs.map(run => ({ title: run.input.title, tasks: run.tasks }))));
}

async function notificationServer() {
  const streams = new Map();
  let resolveReady;
  const allReady = new Promise(resolve => { resolveReady = resolve; });
  const server = http.createServer((request, response) => {
    const topic = /^\/(plane|ntfy)\/json/.exec(request.url)?.[1];
    if (!topic) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    response.flushHeaders();
    streams.set(topic, response);
    if (streams.size === 2) resolveReady();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    ready: () => allReady,
    send(topic, id, data) {
      streams.get(topic).write(JSON.stringify({ event: 'message', id, time: Date.now(), ...data }) + '\n');
    },
    close: () => new Promise(resolve => {
      for (const stream of streams.values()) stream.end();
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}
