const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { parseAutomationRule, readAutomationRules, readAutomationEvent, matchesAutomationEvent } = require('../dist/main/automation-rules');
const { normalizePlaneNotification } = require('../dist/main/notification-core');
const { updateReport } = require('../dist/main/automation-report');

const PROJECT = '11111111-1111-4111-8111-111111111111';
const ISSUE = '22222222-2222-4222-8222-222222222222';
const ASSIGNEE = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';
const RULE = `---
id: assignment
name: Work on an assignment
enabled: true
agent: Codex
when:
  workspace: example
  projectId: ${PROJECT}
  events: [issue.assigned]
  assigneeId: ${ASSIGNEE}
workingDirectory: /tmp
---
Implement the assigned task.
`;

test('assignments use the added recipient and ignore unrelated changes and removals', () => {
  const rule = parseAutomationRule(RULE);
  const match = (action, activity, assignees = [ASSIGNEE]) => {
    const { metadata: { plane } } = normalizePlaneNotification({}, JSON.stringify({
      event: 'issue', action, activity, workspace_slug: 'example',
      data: { id: ISSUE, project: PROJECT, assignee_ids: assignees },
    }));
    return matchesAutomationEvent(rule, plane, readAutomationEvent(plane));
  };
  assert.equal(match('created'), true);
  assert.equal(match('created', undefined, [OTHER]), false);
  assert.equal(match('updated', { field: 'assignees', new_identifier: ASSIGNEE }), true);
  assert.equal(match('updated', { field: 'assignees', old_value: [OTHER], new_value: [OTHER, ASSIGNEE] }), true);
  assert.equal(match('updated', { field: 'assignees', old_identifier: ASSIGNEE }), false);
  assert.equal(match('updated', { field: 'assignees', new_identifier: OTHER }), false);
  assert.equal(match('updated', { field: 'state', new_identifier: ASSIGNEE }), false);
});

test('rule checks report duplicate IDs and misspelled fields', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'noty-automations-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await Promise.all([
    fs.writeFile(path.join(directory, 'a.md'), RULE),
    fs.writeFile(path.join(directory, 'b.md'), RULE),
    fs.writeFile(path.join(directory, 'typo.md'), RULE.replace('assigneeId:', 'assignerId:')),
  ]);
  const entries = await readAutomationRules(directory);
  assert.equal(entries.length, 3);
  assert.match(entries[0].error, /ID 重复/);
  assert.match(entries[1].error, /ID 重复/);
  assert.match(entries[2].error, /未知字段 assignerId/);
  assert.equal(entries.some(entry => entry.rule), false);
});

test('report updates preserve unrelated entries and reject incomplete or injected markers', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'noty-report-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'weekly.md');
  await fs.writeFile(file, '# Weekly\r\n\r\nManual entry\r\n');
  await updateReport(file, 'a', 'First');
  await updateReport(file, 'b', 'Second');
  await updateReport(file, 'a', 'First updated\nMore detail');
  assert.equal(await fs.readFile(file, 'utf8'), [
    '# Weekly', '', 'Manual entry', '', '<!-- noty:a:start -->', 'First updated', 'More detail', '<!-- noty:a:end -->', '',
    '<!-- noty:b:start -->', 'Second', '<!-- noty:b:end -->', '',
  ].join('\r\n'));
  await assert.rejects(updateReport(file, 'a', '<!-- noty:b:end -->'), /保留的周报标记/);
  const damaged = '<!-- noty:a:start -->\nUnfinished marker';
  await fs.writeFile(file, damaged);
  await assert.rejects(updateReport(file, 'a', 'New entry'), /标记不完整/);
  assert.equal(await fs.readFile(file, 'utf8'), damaged);
});
