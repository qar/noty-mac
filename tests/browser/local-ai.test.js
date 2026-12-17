const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron } = require('playwright');

test('a failed local AI test selects its standard error output', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'noty-local-ai-ui-'));
  let application;
  t.after(async () => {
    if (application) await application.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  await fs.writeFile(path.join(directory, 'config.json'), JSON.stringify({
    localAiPrograms: [{
      id: 'fixture-cli',
      name: 'Fixture CLI',
      executable: process.execPath,
      args: ['-e', "process.stderr.write('Error: stdin is not a terminal\\n'); process.exitCode = 1;"],
      versionArgs: [],
      enabled: true,
      promptMode: 'stdin',
      workingDirectory: directory,
      timeoutMs: 10_000,
      environment: [],
      proxy: { mode: 'inherit', httpProxy: '', httpsProxy: '', allProxy: '', noProxy: '' },
    }],
  }));
  application = await electron.launch({
    args: [path.resolve('tests/browser/local-app.cjs'), '--show-main-window'],
    env: { ...process.env, NOTY_TEST_USER_DATA: directory },
  });
  const page = await application.firstWindow({ timeout: 10_000 });
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: '本地 AI', exact: true }).click();
  await page.getByRole('button', { name: '运行测试', exact: true }).click();
  await page.getByText('退出码 1', { exact: true }).waitFor();
  assert.equal(await page.getByRole('tab', { name: /标准错误/ }).getAttribute('aria-selected'), 'true');
  assert.match(await page.getByRole('tabpanel').textContent(), /stdin is not a terminal/);
});
