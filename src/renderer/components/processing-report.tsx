import { useEffect, useState } from 'react';
import type { ProcessingReport, ProcessingReportItem } from '../../main/processing-report';

const POLL_MS = 3000;

export function ProcessingReportView({
  onSelectRun,
}: {
  onSelectRun?(runId: string): void;
}) {
  const [report, setReport] = useState<ProcessingReport | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const processingReport = window.api?.automation?.processingReport;
    if (!processingReport) return;
    let active = true;
    const load = async (): Promise<void> => {
      try {
        const next = await processingReport();
        if (!active) return;
        setReport(next);
        setError('');
      } catch (cause) {
        if (!active) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), POLL_MS);
    const stop = window.api.workflow?.onUpdated?.(() => void load());
    return () => {
      active = false;
      window.clearInterval(timer);
      stop?.();
    };
  }, []);

  const processing = report?.processing ?? [];
  const processed = report?.processed ?? [];

  return (
    <section className="processing-report" aria-labelledby="processing-report-title">
      <header className="processing-report-header">
        <div>
          <h2 id="processing-report-title">处理报告</h2>
          <p>
            {processing.length ? `正在处理 ${processing.length} 个工单` : '当前没有正在处理的工单'}
            {processed.length ? ` · 已处理 ${processed.length} 个` : ''}
          </p>
        </div>
      </header>
      {error ? <p role="alert" className="processing-report-error">{error}</p> : null}
      <ReportGroup title="正在处理" items={processing} empty="没有正在处理的工单" onSelectRun={onSelectRun} />
      <ReportGroup title="已处理" items={processed} empty="还没有处理记录" onSelectRun={onSelectRun} />
    </section>
  );
}

function ReportGroup({
  title,
  items,
  empty,
  onSelectRun,
}: {
  title: string;
  items: ProcessingReportItem[];
  empty: string;
  onSelectRun?(runId: string): void;
}) {
  return (
    <div className="processing-report-group">
        <h3>{title === '正在处理' ? '活跃任务' : title}</h3>
      {items.length ? (
        <ul className="processing-report-list">
          {items.map((item) => (
            <li key={item.id}>
              <button type="button" className="processing-report-item" onClick={() => void openItem(item, onSelectRun)}>
                <span className={`workflow-status is-${item.phase === 'processing' ? 'running' : 'succeeded'}`} aria-hidden="true" />
                <span className="processing-report-main">
                  <strong>
                    <code>{item.key}</code>
                    {item.title !== item.key ? <span>{item.title}</span> : null}
                  </strong>
                  <small>{item.summary}</small>
                </span>
                <span className="processing-report-status">{item.statusLabel}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="processing-report-empty">{empty}</p>
      )}
    </div>
  );
}

async function openItem(
  item: ProcessingReportItem,
  onSelectRun?: (runId: string) => void
): Promise<void> {
  if (item.paneId) {
    await window.api.workspace.jumpPane(item.paneId);
    return;
  }
  if (item.runId && onSelectRun) onSelectRun(item.runId);
}
