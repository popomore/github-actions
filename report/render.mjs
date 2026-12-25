import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const STATUSES = new Set(['success', 'failure', 'cancelled', 'skipped', 'running']);

export function cell(value) {
  return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('|', '&#124;').replace(/\r?\n/g, '<br>');
}

export function validateReport(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) throw new Error('Report must be an object');
  if (report.schema !== undefined && report.schema !== 1) throw new Error('Unsupported report schema version');
  if (typeof report.title !== 'string' || !report.title.trim()) throw new Error('Report needs a title');
  if (!Array.isArray(report.results)) throw new Error('Report needs results');
  for (const row of report.results) {
    if (!row || typeof row.name !== 'string' || !STATUSES.has(row.status)) throw new Error('Invalid result name or status');
    if (row.seconds != null && (!Number.isFinite(row.seconds) || row.seconds < 0)) throw new Error('Invalid duration');
  }
  for (const link of report.links ?? []) {
    const url = new URL(link.url);
    if (!['https:', 'http:'].includes(url.protocol)) throw new Error('Report links must use HTTP(S)');
  }
  return report;
}

export function renderReport(input) {
  const report = validateReport(input);
  const lines = [`## ${cell(report.title)}`, ''];
  for (const [key, value] of Object.entries(report.context ?? {})) lines.push(`**${cell(key)}:** ${cell(value)}`, '');
  lines.push('| Check | Status | Seconds | Detail |', '| --- | --- | ---: | --- |');
  for (const row of report.results) {
    lines.push(`| ${cell(row.name)} | ${row.status} | ${row.seconds == null ? '—' : row.seconds.toFixed(2)} | ${cell(row.detail)} |`);
  }
  if (report.links?.length) {
    lines.push('');
    for (const link of report.links) {
      lines.push(`- [${cell(link.name).replaceAll('[', '&#91;').replaceAll(']', '&#93;')}](<${new URL(link.url).href.replaceAll('>', '%3E')}>)`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function readReport(path) {
  return validateReport(JSON.parse(readFileSync(path, 'utf8')));
}

export function writeReport(path, report) {
  const normalized = validateReport({ schema: 1, ...report });
  writeFileSync(path, `${JSON.stringify(normalized, null, 2)}\n`);
  return normalized;
}

export function writeSummary(report, path = process.env.GITHUB_STEP_SUMMARY) {
  if (!path) throw new Error('GITHUB_STEP_SUMMARY is required');
  const markdown = renderReport(report);
  if (Buffer.byteLength(markdown) > 1_000_000) throw new Error('Summary is too large; link to a full artifact');
  appendFileSync(path, markdown);
  return markdown;
}
