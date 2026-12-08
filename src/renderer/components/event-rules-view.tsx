import { useCallback, useEffect, useState } from 'react';
import { FolderOpen, Pencil, Plus, RefreshCw, Save } from 'lucide-react';
import type { AutomationRuleStatus, AutomationRulesSnapshot, EventProjectChoice, ProjectEventDraft, ProjectPlaneEvent } from '../../main/automation-rules';
import type { LocalAiProgram } from '../../main/local-ai-types';
import type { Channel } from '../../main/notification-types';
import type { Project } from '../../main/types';
import type { WorkflowRun } from '../../main/workflow-types';
import { AutomationActivity } from './automation-activity';

const EVENT_LABELS: Record<ProjectPlaneEvent, string> = {
  'issue.created': '工单新建',
  'issue.updated': '工单更新',
  'issue.commented': '新增评论',
};

export function EventRulesView({ programs, projects, runs, onSelectRun }: {
  programs: LocalAiProgram[];
  projects: Project[];
  runs: WorkflowRun[];
  onSelectRun(runId: string): void;
}) {
  const [rules, setRules] = useState<AutomationRulesSnapshot | null>(null);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [draft, setDraft] = useState<ProjectEventDraft | null>(null);
  const [error, setError] = useState('');
  const refresh = useCallback(async () => {
    try {
      const [snapshot, sources] = await Promise.all([window.api.automation.snapshot(), window.api.getChannels()]);
      setRules(snapshot);
      setChannels(sources.filter(channel => channel.transport !== 'local'));
      setError('');
    } catch (cause) {
      setError(message(cause));
    }
  }, []);
  useEffect(() => {
    void refresh();
    return window.api.workflow.onUpdated(() => void refresh());
  }, [refresh]);
  const openDirectory = async () => {
    try { await window.api.automation.openDirectory(); }
    catch (cause) { setError(message(cause)); }
  };
  const eligible = programs.filter(program => program.enabled && program.promptMode !== 'none');
  const create = () => setDraft({
    name: '', enabled: true, channelId: channels.length === 1 ? channels[0].id : '', project: '',
    events: [], agentId: eligible.length === 1 ? eligible[0].id : '', repository: '', instructions: '',
  });
  const edit = (entry: AutomationRuleStatus) => {
    const rule = entry.projectRule!;
    setDraft({
      id: rule.id, revision: entry.revision, name: rule.name, enabled: rule.enabled,
      channelId: rule.channelId, project: rule.project, events: rule.events,
      agentId: rule.agentId ?? eligible.find(program => program.name === rule.agent)?.id ?? '',
      repository: rule.repository ?? '', baseBranch: rule.baseBranch, args: rule.args, instructions: rule.instructions,
    });
  };
  if (draft) return <RuleEditor key={draft.id ?? 'new'} initial={draft} channels={channels} programs={eligible} projects={projects}
    onCancel={() => setDraft(null)} onSaved={() => { setDraft(null); void refresh(); }} />;

  return <div className="workflow-summary">
    <AutomationActivity runs={runs} onSelectRun={onSelectRun} />
    <header className="workflow-detail-header workflow-rules-header">
      <div><h1>自动化规则</h1></div>
      <div>
        <button type="button" className="icon-btn" title="检查规则" aria-label="检查规则" onClick={() => void refresh()}><RefreshCw /></button>
        <button type="button" className="icon-btn" title="打开规则目录" aria-label="打开规则目录" onClick={() => void openDirectory()}><FolderOpen /></button>
        <button type="button" className="btn btn-primary" onClick={create}><Plus />新建规则</button>
      </div>
    </header>
    {error || rules?.intakeError ? <p role="alert" className="workflow-rule-error">{error || rules?.intakeError}</p> : null}
    {rules ? rules.rules.length
      ? <ul className="workflow-rule-list">{rules.rules.map(entry => <li key={entry.file}>
          <div className="workflow-task-row">
            <span className={`workflow-status ${entry.error ? 'is-failed' : entry.enabled ? 'is-succeeded' : ''}`} />
            <span>{entry.name || entry.file}</span>
            <small>{entry.error ? '需要修正' : entry.enabled ? '已启用' : '已停用'}</small>
            {entry.projectRule ? <button type="button" className="btn btn-secondary" onClick={() => edit(entry)}><Pencil />编辑</button> : null}
          </div>
          {entry.projectRule ? <p className="workflow-task-meta">{entry.projectRule.source === 'plane' ? 'Plane' : 'ntfy'} · {entry.projectRule.agent}</p>
            : entry.name ? <code className="workflow-task-meta">{entry.file}</code> : null}
          {entry.error ? <p className="workflow-task-meta is-error">{entry.error}</p> : null}
        </li>)}</ul>
      : <p>暂无规则</p>
      : !error ? <p role="status">正在读取规则…</p> : null}
  </div>;
}

function RuleEditor({ initial, channels, programs, projects, onCancel, onSaved }: {
  initial: ProjectEventDraft; channels: Channel[]; programs: LocalAiProgram[]; projects: Project[];
  onCancel(): void; onSaved(): void;
}) {
  const [draft, setDraft] = useState(initial);
  const [choices, setChoices] = useState<EventProjectChoice[]>([]);
  const [enterProjectId, setEnterProjectId] = useState(false);
  const [args, setArgs] = useState(initial.args?.join('\n') ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const plane = channels.find(channel => channel.id === draft.channelId)?.type === 'plane';
  const update = (values: Partial<ProjectEventDraft>) => setDraft(next => ({ ...next, ...values }));
  useEffect(() => {
    setChoices([]);
    if (!draft.channelId) return;
    let current = true;
    void window.api.automation.projects(draft.channelId).then(options => { if (current) setChoices(options); })
      .catch(cause => { if (current) setError(message(cause)); });
    return () => { current = false; };
  }, [draft.channelId]);

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      const lines = args.split(/\r?\n/).filter(line => line.trim());
      const override = lines.length ? lines : initial.args?.length === 0 ? initial.args : undefined;
      await window.api.automation.saveRule({ ...draft, args: override });
      onSaved();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setSaving(false);
    }
  };
  const selectRepository = async () => {
    try {
      const directory = await window.api.automation.selectRepository();
      if (directory) update({ repository: directory, baseBranch: undefined });
    } catch (cause) {
      setError(message(cause));
    }
  };
  const selectedEvent = draft.events.length > 1 ? 'custom' : draft.events[0] ?? '';
  const hasRepository = projects.some(project => project.directory === draft.repository);
  const projectList = plane && choices.length > 0;
  const manualProject = enterProjectId || (!!draft.project && !choices.some(choice => choice.project === draft.project));
  return <form className="workflow-summary event-rule-form" onSubmit={event => { event.preventDefault(); void save(); }}>
    <header className="workflow-detail-header workflow-rules-header">
      <div><h1>{draft.id ? '编辑规则' : '新建规则'}</h1></div>
      <div>
        <button type="button" className="btn btn-secondary" onClick={onCancel}>取消</button>
        <button type="submit" className="btn btn-primary" disabled={saving}><Save />{saving ? '保存中…' : '保存规则'}</button>
      </div>
    </header>
    <fieldset disabled={saving}>
      <label className="settings-form-field">
        <span>规则名称</span>
        <input required maxLength={80} value={draft.name} onChange={event => update({ name: event.target.value })} />
      </label>
      <label className="event-rule-toggle"><input type="checkbox" checked={draft.enabled} onChange={event => update({ enabled: event.target.checked })} />启用</label>
    </fieldset>
    <fieldset disabled={saving}>
      <legend>触发</legend>
      <div className="local-ai-form-grid">
        <label className="settings-form-field">
          <span>通知来源</span>
          <select required aria-label="通知来源" value={draft.channelId} onChange={event => {
            setEnterProjectId(false);
            update({ channelId: event.target.value, project: '', events: [] });
          }}>
            <option value="">{channels.length ? '选择通知来源' : '暂无通知来源'}</option>
            {channels.map(channel => <option key={channel.id} value={channel.id}>{channel.type === 'plane' ? 'Plane' : 'ntfy'} · {channel.name}</option>)}
          </select>
        </label>
        <label className="settings-form-field">
          <span>项目</span>
          {projectList ? <select required aria-label="项目" value={manualProject ? 'manual' : draft.project}
            onChange={event => {
              setEnterProjectId(event.target.value === 'manual');
              update({ project: event.target.value === 'manual' ? '' : event.target.value });
            }}>
            <option value="">选择项目</option>
            {choices.map(choice => <option key={choice.project} value={choice.project}>{
              choices.filter(other => other.label === choice.label).length > 1 ? `${choice.label} · ${choice.project.slice(0, 8)}` : choice.label
            }</option>)}
            <option value="manual">输入项目 ID</option>
          </select> : <input required aria-label="项目" value={draft.project} list={plane ? undefined : 'event-rule-projects'}
            placeholder={plane ? 'Plane 项目 ID' : '项目名称'}
            onChange={event => update({ project: event.target.value })} />}
        </label>
        {!plane ? <datalist id="event-rule-projects">{choices.map(choice => <option key={choice.project} value={choice.project} />)}</datalist> : null}
        {projectList && manualProject ? <label className="settings-form-field">
          <span>Plane 项目 ID</span>
          <input required value={draft.project} onChange={event => update({ project: event.target.value })} />
        </label> : null}
        {plane ? <label className="settings-form-field">
          <span>工单事件</span>
          <select value={selectedEvent} onChange={event => update({ events: event.target.value ? [event.target.value as ProjectPlaneEvent] : [] })}>
            <option value="">所有工单事件</option>
            {selectedEvent === 'custom' ? <option value="custom">{draft.events.map(event => EVENT_LABELS[event]).join('、')}</option> : null}
            {Object.entries(EVENT_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label> : null}
      </div>
    </fieldset>
    <fieldset disabled={saving}>
      <legend>执行</legend>
      <div className="local-ai-form-grid">
        <label className="settings-form-field">
          <span>本地 AI 程序</span>
          <select required aria-label="本地 AI 程序" value={draft.agentId} onChange={event => update({ agentId: event.target.value })}>
            <option value="">{programs.length ? '选择本地 AI 程序' : '暂无启用的本地 AI 程序'}</option>
            {programs.map(program => <option key={program.id} value={program.id}>{program.name}{program.model ? ` · ${program.model}` : ''}</option>)}
          </select>
        </label>
        <div className="event-rule-repository">
          <label className="settings-form-field">
            <span>Git 仓库（可选）</span>
            <select aria-label="Git 仓库（可选）" value={draft.repository} onChange={event => update({ repository: event.target.value, baseBranch: undefined })}>
              <option value="">使用程序工作目录</option>
              {draft.repository && !hasRepository ? <option value={draft.repository}>{draft.repository}</option> : null}
              {projects.map(project => <option key={project.id} value={project.directory}>{project.name}</option>)}
            </select>
          </label>
          <button type="button" className="icon-btn" aria-label="选择 Git 仓库" title="选择 Git 仓库" onClick={() => void selectRepository()}><FolderOpen /></button>
        </div>
        <label className="settings-form-field local-ai-span-2">
          <span>提示词</span>
          <textarea required aria-label="提示词" rows={5} value={draft.instructions} onChange={event => update({ instructions: event.target.value })} />
        </label>
        <details className="local-ai-span-2" open={initial.args !== undefined || undefined}>
          <summary>运行参数（可选）</summary>
          <label className="settings-form-field">
            <span>每行一项参数</span>
            <textarea rows={4} placeholder="留空沿用程序参数" value={args} spellCheck={false} onChange={event => setArgs(event.target.value)} />
          </label>
        </details>
      </div>
    </fieldset>
    {error ? <p role="alert" className="workflow-rule-error">{error}</p> : null}
  </form>;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
