import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export function reportEntry(document: string, key: string): { text: string; range?: [number, number] } {
  const start = `<!-- noty:${key}:start -->`;
  const end = `<!-- noty:${key}:end -->`;
  const first = document.indexOf(start);
  const last = document.indexOf(end);
  if (first === -1 && last === -1) return { text: '' };
  if (last < 0 || first < 0 || last < first + start.length
    || document.indexOf(start, first + start.length) !== -1 || document.indexOf(end, last + end.length) !== -1) {
    throw new Error('周报中的 Noty 任务标记不完整或重复');
  }
  return { text: document.slice(first + start.length, last).trim(), range: [first, last + end.length] };
}

export async function readReport(file: string): Promise<string> {
  return fs.readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
}

export async function updateReport(file: string, key: string, markdown: string): Promise<void> {
  const text = markdown.trim();
  if (!text || text.includes('<!-- noty:') || text.includes('\0') || text.length > 24_000) {
    throw new Error('agent 输出为空、过长或包含保留的周报标记');
  }
  const target = await fs.realpath(file).catch(error => {
    if (error.code === 'ENOENT') return file;
    throw error;
  });
  const before = await fs.lstat(target).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (before && !before.isFile()) throw new Error('周报路径需要指向可读写的文件');
  const document = await readReport(target);
  const { range } = reportEntry(document, key);
  const newline = document.includes('\r\n') ? '\r\n' : '\n';
  const entry = [`<!-- noty:${key}:start -->`, text.replace(/\r?\n/g, newline), `<!-- noty:${key}:end -->`].join(newline);
  const next = range ? document.slice(0, range[0]) + entry + document.slice(range[1])
    : document + (document && !document.endsWith(newline + newline) ? document.endsWith(newline) ? newline : newline + newline : '')
      + entry + newline;
  if (next === document) return;
  const mode = before ? before.mode & 0o777 : 0o600;
  const temporary = path.join(path.dirname(target), `.noty-report-${randomUUID()}`);
  try {
    await fs.writeFile(temporary, next, { flag: 'wx', mode });
    if (await readReport(target) !== document) throw new Error('写入期间周报已被修改，请重试');
    await fs.rename(temporary, target);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}
