const test = require('node:test');
const assert = require('node:assert/strict');
const {
  clipSummary,
  extractIssueKey,
  summarizeCapture,
  classifyTmuxCapture,
  itemFromWorkflowRun,
  itemFromTmuxWindow,
  mergeProcessingReport,
  PROCESSING_REPORT_SUMMARY_LIMIT,
} = require('../dist/main/processing-report');

test('clips summaries to 100 characters without splitting the last visible char', () => {
  const text = '甲'.repeat(120);
  const clipped = clipSummary(text);
  assert.equal([...clipped].length, PROCESSING_REPORT_SUMMARY_LIMIT);
  assert.equal(clipSummary('  设温圆盘手势  '), '设温圆盘手势');
});

test('extracts a Plane issue key from titles and urls', () => {
  assert.equal(extractIssueKey('WKQ-836'), 'WKQ-836');
  assert.equal(extractIssueKey('处理 WKQ-836 扫码配对'), 'WKQ-836');
  assert.equal(
    extractIssueKey('https://team.rti-tek.fr/rti-tek/projects/x/issues/WKQ-836'),
    'WKQ-836'
  );
});

test('summarizes grok pane capture into a glanceable line', () => {
  const capture = [
    '╭────╮',
    'Shift+Tab:mode  │  Ctrl+x:shortcuts',
    'xAI (Grok) - Bun - 4.6 (high) · always-approve',
    '重新跑。用户要求按当前工单全文再处理。',
    '扫码配对失败是 Matter QR 被当成非 Rti-Tek 产品拦截。已开 PR #558。',
    'Worked for 18m20s',
    '❯',
  ].join('\n');
  const summary = summarizeCapture(capture);
  assert.ok([...summary].length <= 100);
  assert.match(summary, /Matter QR|PR #558/);
  assert.equal(classifyTmuxCapture('grok-1.0.112-ma', false, capture), 'processed');
  assert.equal(
    classifyTmuxCapture('grok-1.0.112-ma', false, 'Thinking… 13s'),
    'processing'
  );
});

test('builds a report item from a workflow run note', () => {
  const run = {
    id: 'run-1',
    workflowId: 'wf',
    definition: { stages: [] },
    input: { title: 'WKQ-836' },
    status: 'completed',
    tasks: {
      agent: {
        taskId: 'agent',
        status: 'succeeded',
        attempts: [],
        note: '扫码配对失败是 Matter QR 被拦截。已开 PR #558。',
      },
    },
    contexts: [],
    createdAt: 1,
    updatedAt: 20,
    completedAt: 20,
    automation: {
      ruleId: 'r',
      key: 'k',
      channelId: 'c',
      baseUrl: 'https://team.rti-tek.fr',
      workspace: 'rti-tek',
      projectId: 'p',
      issueId: 'i',
      issueUrl: 'https://team.rti-tek.fr/rti-tek/browse/WKQ-836',
      item: { title: 'APP扫码蓝牙配对失败', identifier: 'WKQ-836' },
      comment: '',
      change: '',
    },
  };
  const item = itemFromWorkflowRun(run);
  assert.equal(item.key, 'WKQ-836');
  assert.equal(item.phase, 'processed');
  assert.equal(item.summary, '扫码配对失败是 Matter QR 被拦截。已开 PR #558。');
});

test('merges tmux and run items, keeping processing over history', () => {
  const live = itemFromTmuxWindow({
    name: 'WKQ-836',
    paneId: '%12',
    dead: false,
    command: 'grok-1.0.112-ma',
    capture: 'Thinking… 4s',
    updatedAt: 50,
  });
  const history = [
    {
      id: 'old',
      key: 'WKQ-836',
      title: 'APP扫码蓝牙配对失败',
      phase: 'processed',
      statusLabel: '已处理',
      summary: '上次已开 PR',
      updatedAt: 10,
    },
  ];
  const report = mergeProcessingReport([live], history);
  assert.equal(report.processing.length, 1);
  assert.equal(report.processing[0].key, 'WKQ-836');
  assert.equal(report.processed.length, 0);
});
