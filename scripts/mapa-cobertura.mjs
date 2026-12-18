import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const AC_ID_RE = /^AC-[A-Z]+-\d+-\d+$/;
const AC_ID_GLOBAL_RE = /\bAC-[A-Z]+-\d+-\d+\b/g;
const TEST_FILE_RE = /\.(test|spec)\.[cm]?[jt]sx?$/;

const cleanCell = (cell) => cell.replace(/`/g, '').replace(/\*\*/g, '').trim();

/** Normalizes the "Estado hoy" column into a canonical status key. */
export function normalizeCriterionStatus(rawStatus) {
  const s = cleanCell(rawStatus);
  if (/^retirado\b/i.test(s)) return 'RETIRADO';
  if (/^OK\b/i.test(s)) return 'OK';
  if (/^GAP\b/i.test(s)) return 'GAP';
  if (/^(No implementable|Derivada)\b/i.test(s)) return 'NO_IMPLEMENTABLE';
  return 'SIN_EJECUTAR';
}

function parseTraceabilitySection(content) {
  const heading = /^##\s+Trazabilidad y estado\s*$/m.exec(content);
  if (!heading) return null;

  const rest = content.slice(heading.index + heading[0].length);
  const nextHeading = /^##\s+/m.exec(rest);
  const section = nextHeading ? rest.slice(0, nextHeading.index) : rest;

  const criteria = [];
  let retiredCount = 0;

  for (const rawLine of section.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('|')) continue;
    const cols = line
      .slice(1, line.endsWith('|') ? -1 : undefined)
      .split('|')
      .map((c) => c.trim());
    if (cols.length < 3) continue;

    const id = cleanCell(cols[0]);
    if (!AC_ID_RE.test(id)) continue;

    const status = normalizeCriterionStatus(cols[2]);
    if (status === 'RETIRADO') {
      retiredCount += 1;
      continue;
    }
    criteria.push({ id, rule: cleanCell(cols[1]), status, rawStatus: cols[2] });
  }

  return { criteria, retiredCount };
}

export function parseUserStories(docsDir) {
  if (!fs.existsSync(docsDir)) throw new Error(`No existe: ${docsDir}`);
  const files = fs
    .readdirSync(docsDir)
    .filter((n) => n.endsWith('.md'))
    .sort((a, b) => a.localeCompare(b));
  const modules = [];
  for (const file of files) {
    const parsed = parseTraceabilitySection(fs.readFileSync(path.join(docsDir, file), 'utf8'));
    if (parsed) modules.push({ file, name: file.replace(/\.md$/i, ''), ...parsed });
  }
  return modules;
}

function skipString(source, start) {
  const quote = source[start];
  let i = start + 1;
  while (i < source.length) {
    if (source[i] === '\\') {
      i += 2;
      continue;
    }
    if (source[i] === quote) return i + 1;
    i += 1;
  }
  return source.length;
}

/** Strips JS // and /* comments while preserving string/template literals. */
function stripJsComments(source) {
  let out = '';
  for (let i = 0; i < source.length;) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = skipString(source, i);
      out += source.slice(i, end);
      i = end;
    } else if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      i = nl === -1 ? source.length : nl;
    } else if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      const slice = source.slice(i, end === -1 ? source.length : end + 2);
      out += slice.replace(/[^\n]/g, '');
      i = end === -1 ? source.length : end + 2;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

function skipBalancedParens(source, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < source.length;) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipString(source, i);
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')' && --depth === 0) return i + 1;
    i += 1;
  }
  return -1;
}

function readStringLiteral(source, start) {
  const quote = source[start];
  if (quote !== "'" && quote !== '"' && quote !== '`') return null;
  let value = '';
  for (let i = start + 1; i < source.length; i += 1) {
    if (source[i] === '\\' && i + 1 < source.length) {
      value += source[++i];
      continue;
    }
    if (source[i] === quote) return value;
    value += source[i];
  }
  return null;
}

/** Extracts AC-* IDs from describe/it/test titles, ignoring comments and .skip/.todo. */
export function extractAcIdsFromTestSource(source) {
  const cleaned = stripJsComments(source);
  const found = new Set();
  const callRe = /(?:^|[^A-Za-z0-9_$.])(describe|it|test)((?:\.[A-Za-z_][A-Za-z0-9_]*)*)\s*\(/g;

  for (let m; (m = callRe.exec(cleaned)) !== null;) {
    const modifiers = m[2] || '';
    if (/\.(skip|todo)\b/.test(modifiers)) continue;

    let argStart = m.index + m[0].length;
    if (/\.each\b/.test(modifiers)) {
      const afterEach = skipBalancedParens(cleaned, argStart - 1);
      if (afterEach === -1) continue;
      let cursor = afterEach;
      while (cursor < cleaned.length && /\s/.test(cleaned[cursor])) cursor += 1;
      if (cleaned[cursor] !== '(') continue;
      argStart = cursor + 1;
    }

    while (argStart < cleaned.length && /\s/.test(cleaned[argStart])) argStart += 1;
    const title = readStringLiteral(cleaned, argStart);
    if (!title) continue;

    for (const id of title.match(AC_ID_GLOBAL_RE) ?? []) {
      found.add(id);
    }
  }
  return found;
}

function collectTestFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...collectTestFiles(full));
    else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) results.push(full);
  }
  return results;
}

/** Scans test directories and maps each covered AC-* ID to relative file paths. */
export function scanTestDirectories(testDirs, rootDir = process.cwd()) {
  const coverage = new Map();
  for (const dir of testDirs) {
    for (const filePath of collectTestFiles(dir).sort((a, b) => a.localeCompare(b))) {
      const ids = extractAcIdsFromTestSource(fs.readFileSync(filePath, 'utf8'));
      const rel = path.relative(rootDir, filePath).split(path.sep).join('/');
      for (const id of ids) {
        if (!coverage.has(id)) coverage.set(id, []);
        coverage.get(id).push(rel);
      }
    }
  }
  return coverage;
}

/** Builds the per-module and total AC-to-test coverage report. */
export function buildCoverageReport({
  rootDir = process.cwd(),
  docsDir = path.join(rootDir, 'docs', 'user-stories'),
  testDirs = [path.join(rootDir, 'server', 'tests'), path.join(rootDir, 'client', 'tests')],
} = {}) {
  const parsedModules = parseUserStories(docsDir);
  const testMap = scanTestDirectories(testDirs, rootDir);
  const totals = { total: 0, conTest: 0, sinTest: 0, ok: 0, gap: 0, okGapSinTest: 0, retirados: 0 };

  const modules = parsedModules.map((mod) => {
    let [conTest, sinTest, ok, gap] = [0, 0, 0, 0];
    const okGapSinTest = [];
    for (const c of mod.criteria) {
      const hasTest = testMap.has(c.id);
      if (hasTest) conTest += 1;
      else sinTest += 1;
      if (c.status === 'OK') ok += 1;
      else if (c.status === 'GAP') gap += 1;
      if ((c.status === 'OK' || c.status === 'GAP') && !hasTest) {
        okGapSinTest.push({ id: c.id, status: c.status, module: mod.name });
      }
    }
    const total = mod.criteria.length;
    totals.total += total;
    totals.conTest += conTest;
    totals.sinTest += sinTest;
    totals.ok += ok;
    totals.gap += gap;
    totals.okGapSinTest += okGapSinTest.length;
    totals.retirados += mod.retiredCount;
    return {
      file: mod.file,
      name: mod.name,
      total,
      conTest,
      sinTest,
      ok,
      gap,
      okGapSinTest,
      retirados: mod.retiredCount,
    };
  });

  return { modules, totals, hasViolations: totals.okGapSinTest > 0 };
}

/** Formats the coverage report as a text table plus missing OK/GAP violations. */
export function formatCoverageReport(report) {
  const headers = ['Módulo', 'Total', 'Con test', 'Sin test', 'OK', 'GAP', 'OK/GAP sin test'];
  const toRow = (name, s) => [
    name,
    String(s.total),
    String(s.conTest),
    String(s.sinTest),
    String(s.ok),
    String(s.gap),
    String(Array.isArray(s.okGapSinTest) ? s.okGapSinTest.length : s.okGapSinTest),
  ];
  const rows = report.modules.map((m) => toRow(m.name, m));
  const totalRow = toRow('TOTAL', report.totals);
  const widths = headers.map((_, i) =>
    Math.max(...[headers, ...rows, totalRow].map((r) => r[i].length))
  );
  const fmt = (r) =>
    r.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join(' | ');
  const sep = widths.map((w) => '-'.repeat(w)).join('-|-');

  const lines = [
    'Mapa AC↔test — Cobertura de criterios de aceptación',
    '',
    fmt(headers),
    sep,
    ...rows.map(fmt),
    sep,
    fmt(totalRow),
  ];

  if (report.totals.retirados > 0) {
    lines.push('', `Nota: ${report.totals.retirados} criterio(s) retirado(s) excluido(s).`);
  }
  const missing = report.modules.flatMap((m) => m.okGapSinTest);
  if (missing.length > 0) {
    lines.push('', `ERROR: ${missing.length} criterio(s) en OK/GAP sin test asociado:`);
    for (const item of missing) lines.push(`- [${item.module}] ${item.id} (${item.status})`);
  } else {
    lines.push('', 'OK: todos los criterios marcados OK o GAP tienen test asociado.');
  }
  return `${lines.join('\n')}\n`;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  const report = buildCoverageReport();
  process.stdout.write(formatCoverageReport(report));
  process.exitCode = report.hasViolations ? 1 : 0;
}
