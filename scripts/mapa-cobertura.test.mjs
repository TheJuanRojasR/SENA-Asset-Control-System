import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildCoverageReport,
  extractAcIdsFromTestSource,
  formatCoverageReport,
} from './mapa-cobertura.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SCRIPT_PATH = path.join(__dirname, 'mapa-cobertura.mjs');

function withTempWorkspace(mdFiles, testFiles, fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mapa-cobertura-'));
  const docsDir = path.join(tmpDir, 'docs', 'user-stories');
  fs.mkdirSync(docsDir, { recursive: true });
  for (const [name, content] of Object.entries(mdFiles)) {
    fs.writeFileSync(path.join(docsDir, name), content, 'utf8');
  }
  for (const [rel, content] of Object.entries(testFiles)) {
    const full = path.join(tmpDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  try {
    fn(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('lee los 11 módulos reales y suma exactamente 285 criterios vigentes', () => {
  const report = buildCoverageReport({ rootDir: REPO_ROOT });
  assert.equal(report.modules.length, 11);
  assert.equal(report.totals.total, 285);
  assert.equal(report.totals.retirados, 1);

  const output = formatCoverageReport(report);
  assert.match(output, /01-autenticacion/);
  assert.match(output, /TOTAL\s+\|\s+285/);
});

test('extractAcIdsFromTestSource detecta describe/it/test/failing e ignora comentarios y skip/todo', () => {
  const source = `
    // it('AC-AUTH-01-1 — comentado de linea', () => {})
    /* describe('AC-AUTH-01-2 — comentado en bloque', () => {}) */
    const decoy = 'AC-AUTH-01-3 — string suelto fuera de test';

    describe('AC-AUTH-01-4 — grupo en describe', () => {
      it('AC-AUTH-01-5 — caso en it', async () => {});
      it.failing("AC-AUTH-01-6 — caso en it.failing", () => {});
      test(\`AC-AUTH-02-1 — caso en test con backticks\`, () => {});
      it.each([1, 2])('AC-AUTH-02-2 — caso parametrizado #%i', () => {});
      it.skip('AC-AUTH-02-3 — debe ignorarse por skip', () => {});
      it.todo('AC-AUTH-02-4 — debe ignorarse por todo');
      test.skip('AC-AUTH-02-5 — debe ignorarse por test.skip', () => {});
    });
  `;
  const ids = [...extractAcIdsFromTestSource(source)].sort();
  assert.deepEqual(ids, [
    'AC-AUTH-01-4',
    'AC-AUTH-01-5',
    'AC-AUTH-01-6',
    'AC-AUTH-02-1',
    'AC-AUTH-02-2',
  ]);
});

test('sale con código 1 cuando un criterio marcado OK o GAP no tiene test', () => {
  const md = `## Trazabilidad y estado\n| Criterio | Regla | Estado hoy |\n|---|---|---|\n| \`AC-AUTH-01-1\` | \`RN-AUTH-02\` | \`OK\` |\n| \`AC-AUTH-01-2\` | \`RN-AUTH-03\` | \`GAP\` — \`DEF-AUTH-001\` |\n| \`AC-AUTH-01-3\` | \`Estándar\` | Sin ejecutar |\n`;
  withTempWorkspace(
    { '01-auth.md': md },
    { 'server/tests/auth.test.js': `it('AC-AUTH-01-1 — ok', () => {});` },
    (tmpDir) => {
      assert.throws(
        () => execFileSync(process.execPath, [SCRIPT_PATH], { cwd: tmpDir, encoding: 'utf8' }),
        (err) => err.status === 1 && /AC-AUTH-01-2 \(GAP\)/.test(err.stdout)
      );
    }
  );
});

test('sale con código 0 cuando todos los criterios OK/GAP tienen test (incluyendo it.failing)', () => {
  const md = `## Trazabilidad y estado\n| Criterio | Regla | Estado hoy |\n|---|---|---|\n| \`AC-AUTH-01-1\` | \`RN-AUTH-02\` | \`OK\` |\n| \`AC-AUTH-01-2\` | \`RN-AUTH-03\` | \`GAP\` — \`DEF-AUTH-001\` |\n| \`AC-AUTH-01-3\` | \`Estándar\` | Sin ejecutar |\n| \`AC-PAN-02-3\` | \`RN-PAN-01\` | **Retirado** |\n`;
  const testSrc = `describe('AC-AUTH-01-1 — ok', () => { it.failing('AC-AUTH-01-2 — gap', () => {}); });`;
  withTempWorkspace({ '01-auth.md': md }, { 'server/tests/auth.test.js': testSrc }, (tmpDir) => {
    const out = execFileSync(process.execPath, [SCRIPT_PATH], { cwd: tmpDir, encoding: 'utf8' });
    assert.match(out, /TOTAL\s+\|\s+3\s+\|\s+2\s+\|\s+1\s+\|\s+1\s+\|\s+1\s+\|\s+0/);
    assert.match(out, /OK: todos los criterios marcados OK o GAP tienen test asociado\./);
  });
});
