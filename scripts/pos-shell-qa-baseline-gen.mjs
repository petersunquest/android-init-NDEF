#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  START_COMMIT,
  applyRetiredDomainGuard,
  baselineKey,
  exportCommit,
  readPinnedGuard,
  readPinnedList,
  scanTree,
  sha256,
} from './pos-shell-qa-scan-lib.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');
const defaultOutput = path.join(scriptDir, 'pos-shell-qa-baseline.json');
const oneTimeRegeneration = '第二次一次性重生成，经总协调 11:55Z 准；此后只准减';
const regenerationHistory = [
  { approvedAt: '2026-12-11T10:37Z', fromEntries: 44, toEntries: 82 },
  { approvedAt: '2026-12-11T11:55Z', fromEntries: 82, toEntries: 85 },
];

function resolvedTarget(candidate) {
  const absolute = path.resolve(candidate);
  let existing = absolute;
  const suffix = [];
  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) throw new Error(`cannot resolve path parent: ${candidate}`);
    suffix.unshift(path.basename(existing));
    existing = parent;
  }
  return path.resolve(realpathSync(existing), ...suffix);
}

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function parseArgs(args) {
  const options = {};
  const seen = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (!['--commit', '--output', '--backup', '--evidence-output', '--tmp-root'].includes(key)) {
      throw new Error(`unknown argument: ${key}`);
    }
    if (seen.has(key)) throw new Error(`duplicate argument: ${key}`);
    seen.add(key);
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${key} requires a value`);
    const optionName = key.slice(2).replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
    options[optionName] = value;
    index += 1;
  }
  const currentHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  const commit = options.commit ?? currentHead;
  if (!/^[0-9a-f]{40}$/i.test(commit)) throw new Error('--commit must be a full 40-character commit SHA');
  if (commit !== START_COMMIT || currentHead !== START_COMMIT && options.commit === undefined) {
    throw new Error(`baseline generation is permitted only when HEAD or --commit equals ${START_COMMIT}`);
  }
  for (const name of ['backup', 'evidenceOutput', 'tmpRoot']) {
    if (!options[name]) throw new Error(`--${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)} is required`);
  }
  const repoCanonical = realpathSync(repoRoot);
  const output = path.resolve(repoRoot, options.output ?? defaultOutput);
  const backup = resolvedTarget(options.backup);
  const evidenceOutput = resolvedTarget(options.evidenceOutput);
  const tmpRoot = resolvedTarget(options.tmpRoot);
  if (output !== defaultOutput) throw new Error(`--output must be ${defaultOutput}`);
  for (const [name, candidate] of Object.entries({ backup, evidenceOutput, tmpRoot })) {
    if (isWithin(repoCanonical, candidate)) throw new Error(`--${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)} must resolve outside repository: ${candidate}`);
  }
  return { commit, currentHead, output, backup, evidenceOutput, tmpRoot };
}

function compareFindings(oldFindings, newFindings) {
  const remainingNew = newFindings.map((item) => ({ item, used: false }));
  const retained = [];
  const rekeyed = [];
  const removed = [];
  for (const old of oldFindings) {
    let match = remainingNew.find((candidate) => !candidate.used && baselineKey(candidate.item) === baselineKey(old));
    if (match) {
      match.used = true;
      retained.push({ old, current: match.item });
      continue;
    }
    match = remainingNew.find((candidate) => !candidate.used && candidate.item.path === old.path && candidate.item.lineSha256 === old.lineSha256);
    if (match) {
      match.used = true;
      rekeyed.push({ old, current: match.item });
    } else removed.push(old);
  }
  const added = remainingNew.filter((candidate) => !candidate.used).map((candidate) => candidate.item);
  return {
    retained: { count: retained.length, entries: retained },
    rekeyed: { count: rekeyed.length, entries: rekeyed },
    removed: { count: removed.length, entries: removed },
    added: { count: added.length, entries: added },
  };
}

function rewriteEmbeddedAllowlist(checkerPath, keys) {
  const original = readFileSync(checkerPath, 'utf8');
  const startMarker = '// BEGIN GENERATED ALLOWLIST_KEYS';
  const endMarker = '// END GENERATED ALLOWLIST_KEYS';
  const start = original.indexOf(startMarker);
  const end = original.indexOf(endMarker);
  if (start < 0 || end < 0 || end <= start || original.indexOf(startMarker, start + startMarker.length) >= 0
    || original.indexOf(endMarker, end + endMarker.length) >= 0) {
    throw new Error('generated ALLOWLIST_KEYS marker pair is missing or ambiguous');
  }
  const betweenStart = start + startMarker.length;
  const region = original.slice(betweenStart, end);
  const declaration = /\nconst ALLOWLIST_KEYS = \[[\s\S]*?\]\s*;?\s*$/;
  if (!declaration.test(region)) throw new Error('embedded ALLOWLIST_KEYS declaration not found between markers');
  const replacement = `\nconst ALLOWLIST_KEYS = ${JSON.stringify(keys, null, 2)};\n`;
  return { original, updated: `${original.slice(0, betweenStart)}${region.replace(declaration, replacement)}${original.slice(end)}` };
}

function sourceLine(commit, item) {
  const source = execFileSync('git', ['show', `${commit}:${item.path}`], { cwd: repoRoot, maxBuffer: 32 * 1024 * 1024 });
  const lineNumber = item.line > 0 ? item.line : 1;
  const line = execFileSync('sed', ['-n', `${lineNumber}p`], { cwd: repoRoot, input: source, encoding: 'utf8' }).replace(/\r?\n$/, '');
  if (!line) throw new Error(`source line missing: ${item.path}:${lineNumber}`);
  return { lineNumber, line, lineSha256: sha256(line) };
}

function buildEvidence(commit, diff, guardInfo) {
  const lines = [
    `generatedFromCommit=${commit}`,
    `newBaselineEntries=${diff.added.count}`,
    `retiredDomainGuardEntries=${guardInfo.guard.entries.length}`,
    '',
    '## New baseline entries: source verification',
  ];
  diff.added.entries.forEach((item, index) => {
    const source = sourceLine(commit, item);
    if (item.line > 0 && source.lineSha256 !== item.lineSha256) {
      throw new Error(`baseline source SHA-256 mismatch: ${item.path}:${item.line}`);
    }
    lines.push(`[baseline ${index + 1}/${diff.added.count}] ${item.category} ${item.path}:${item.line} identifier=${JSON.stringify(item.identifier)} lineSha256=${item.lineSha256}`);
    lines.push(`命令：git show ${commit}:${item.path} | sed -n '${source.lineNumber}p'`);
    lines.push(`输出：${source.line}`);
    lines.push(`原样源行 SHA-256：${source.lineSha256}`);
    if (item.line === 0) lines.push('说明：该项是路径级 finding，line=0；按约定核对文件首行，finding 的 lineSha256 是相对路径哈希。');
    lines.push('');
  });
  lines.push('## Retired-domain guard entries: source verification');
  guardInfo.guard.entries.forEach((item, index) => {
    const source = sourceLine(commit, item);
    if (source.lineSha256 !== item.lineSha256) throw new Error(`guard source SHA-256 mismatch: ${item.path}:${item.line}`);
    const matches = [...source.line.matchAll(/beamio\.app/gi)].length;
    if (matches !== item.count) throw new Error(`guard source occurrence count mismatch: ${item.path}:${item.line}; expected ${item.count}, got ${matches}`);
    lines.push(`[guard ${index + 1}/${guardInfo.guard.entries.length}] ${item.path}:${item.line} role=${item.role} count=${item.count} lineSha256=${item.lineSha256}`);
    lines.push(`理由：${item.reason}`);
    lines.push(`命令：git show ${commit}:${item.path} | sed -n '${item.line}p'`);
    lines.push(`输出：${source.line}`);
    lines.push(`原样源行 SHA-256：${source.lineSha256}`);
    lines.push('');
  });
  return `${lines.join('\n')}\n`;
}

function buildAnnotations(findings) {
  const targets = [
    { path: 'src/android/softPOS/play-console/store-listing-en.txt', line: 58, category: 'RETIRED_DOMAIN', count: 1, note: '应用 ID，非域名，守则明示不改' },
    { path: 'src/iOS/softPOS/softPOS/ContentView.swift', line: 170, category: 'RETIRED_DOMAIN', count: 2, note: 'P46 待 Peter 裁定，甲案落地即删' },
    { path: 'src/android/softPOS/app/src/debug/AndroidManifest.xml', line: 6, category: 'QA_PACKAGE', count: 1, note: '既有点因 M2 新增 android:name .qa. 规则重键，原行未变，非新增 QA 代码' },
  ];
  return targets.map((target) => {
    const matches = findings.filter((item) => item.path === target.path && item.line === target.line && item.category === target.category);
    if (matches.length !== target.count || new Set(matches.map(baselineKey)).size !== 1) {
      throw new Error(`annotation target mismatch: ${target.path}:${target.line}; expected ${target.count}, got ${matches.length}`);
    }
    return { key: baselineKey(matches[0]), note: target.note };
  });
}

function validateExpectedDelta(diff) {
  const added = diff.added.entries.map((item) => `${item.category}\t${item.path}\t${item.line}\t${item.lineSha256}`).sort();
  const expectedAdded = [
    'RETIRED_DOMAIN\tsrc/android/softPOS/play-console/store-listing-en.txt\t58\t81937c4dd7e8655471777d42737681acb10349f416dad6e19b11e520bc10df38',
    'RETIRED_DOMAIN\tsrc/iOS/softPOS/softPOS/ContentView.swift\t170\t820607d9a65e184da1511fe8a26dd2d196fd1d354714fab6ced9c82b97eb71bc',
    'RETIRED_DOMAIN\tsrc/iOS/softPOS/softPOS/ContentView.swift\t170\t820607d9a65e184da1511fe8a26dd2d196fd1d354714fab6ced9c82b97eb71bc',
  ].sort();
  const rekeyed = diff.rekeyed.entries.map(({ current }) => `${current.category}\t${current.path}\t${current.line}\t${current.lineSha256}`).sort();
  const expectedRekeyed = ['QA_PACKAGE\tsrc/android/softPOS/app/src/debug/AndroidManifest.xml\t6\t44c7380db1d8e879c3a578aaf4bc4a48c1ae059db04a1a5400322ea9960cd52f'];
  if (diff.retained.count !== 81 || diff.added.count !== 3 || diff.rekeyed.count !== 1 || diff.removed.count !== 0
    || JSON.stringify(added) !== JSON.stringify(expectedAdded) || JSON.stringify(rekeyed) !== JSON.stringify(expectedRekeyed)) {
    throw new Error(`unexpected 82-to-85 delta: ${JSON.stringify(Object.fromEntries(Object.entries(diff).map(([name, value]) => [name, value.count])))}`);
  }
}

async function main() {
  let options;
  try { options = parseArgs(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`refused: ${error.message}\n`); process.exit(2); }

  let listInfo;
  let guardInfo;
  let oldBaseline;
  try {
    listInfo = readPinnedList(path.join(scriptDir, 'pos-shell-qa-identifier-list.json'));
    guardInfo = readPinnedGuard(path.join(scriptDir, 'pos-shell-qa-retired-domain-guard.json'));
    oldBaseline = JSON.parse(readFileSync(options.backup, 'utf8'));
    if (!Array.isArray(oldBaseline.findings) || oldBaseline.findings.length !== 82) throw new Error('backup baseline must contain exactly 82 findings');
  } catch (error) { process.stderr.write(`refused: ${error.message}\n`); process.exit(2); }

  if (!existsSync(options.output) || !existsSync(options.backup)) {
    process.stderr.write('refused: existing baseline and required backup must both exist before one-time regeneration\n');
    process.exit(2);
  }
  const originalBaselineBytes = readFileSync(options.output);
  const backupBytes = readFileSync(options.backup);
  if (sha256(originalBaselineBytes) !== sha256(backupBytes)) {
    process.stderr.write('refused: --backup does not match the existing baseline\n');
    process.exit(2);
  }

  let exported;
  let checkerCandidate;
  let baselineTemp;
  let evidenceTemp;
  let checkerInstalled = false;
  let checkerOriginalBytes;
  try {
    exported = exportCommit(repoRoot, options.commit, options.tmpRoot);
    const result = scanTree(exported.root, listInfo.list);
    applyRetiredDomainGuard(result, guardInfo.guard);
    if (result.errors.length > 0) throw new Error(`source scan errors: ${JSON.stringify(result.errors)}`);
    if ((result.retiredDomainGuard?.mismatches ?? []).length > 0) {
      throw new Error(`guard entries do not exactly match source path/hash/count: ${JSON.stringify(result.retiredDomainGuard.mismatches)}`);
    }

    const diffFromPrevious = compareFindings(oldBaseline.findings, result.findings);
    validateExpectedDelta(diffFromPrevious);
    const keys = result.findings.map(baselineKey);
    const checkerPath = path.join(scriptDir, 'pos-shell-qa-freeze-check.mjs');
    const checkerRewrite = rewriteEmbeddedAllowlist(checkerPath, keys);
    checkerOriginalBytes = Buffer.from(checkerRewrite.original, 'utf8');
    const finalCheckerSha = sha256(Buffer.from(checkerRewrite.updated));
    const scannerSha = sha256(readFileSync(path.join(scriptDir, 'pos-shell-qa-scan-lib.mjs')));
    const ruleVersion = {
      identifierListSha256: listInfo.sha256,
      retiredDomainGuardSha256: guardInfo.sha256,
      checkerSha256: finalCheckerSha,
      scanLibrarySha256: scannerSha,
    };
    const baseline = {
      schemaVersion: 3,
      ruleVersion,
      generatedFromCommit: START_COMMIT,
      oneTimeRegeneration,
      regenerationHistory,
      diffFromPrevious,
      policy: '合入模式专用；候选仅由总协调批准的一次性重生成产生，此后只准减。正式模式不读取基线。',
      annotations: buildAnnotations(result.findings),
      findings: result.findings,
    };
    const baselineBytes = Buffer.from(`${JSON.stringify(baseline, null, 2)}\n`);
    const evidenceBytes = Buffer.from(buildEvidence(options.commit, diffFromPrevious, guardInfo), 'utf8');

    checkerCandidate = `${checkerPath}.candidate-${process.pid}`;
    baselineTemp = `${options.output}.candidate-${process.pid}`;
    evidenceTemp = `${options.evidenceOutput}.candidate-${process.pid}`;
    writeFileSync(checkerCandidate, checkerRewrite.updated, { flag: 'wx' });
    writeFileSync(baselineTemp, baselineBytes, { flag: 'wx' });
    writeFileSync(evidenceTemp, evidenceBytes, { flag: 'wx' });
    renameSync(checkerCandidate, checkerPath);
    checkerInstalled = true;
    renameSync(baselineTemp, options.output);
    renameSync(evidenceTemp, options.evidenceOutput);

    process.stdout.write(`baseline_written=${options.output}\n`);
    process.stdout.write(`source_evidence_written=${options.evidenceOutput}\n`);
    process.stdout.write(`generatedFromCommit=${START_COMMIT}\nentries=${result.findings.length}\n`);
    process.stdout.write(`baseline_sha256=${sha256(baselineBytes)}\n`);
    process.stdout.write(`ruleVersion=${JSON.stringify(ruleVersion)}\n`);
    process.stdout.write(`category_counts=${JSON.stringify(Object.fromEntries([...new Set(result.findings.map((item) => item.category))].sort().map((category) => [category, result.findings.filter((item) => item.category === category).length])))}\n`);
    process.stdout.write(`guard_suppressed=${result.retiredDomainGuard.suppressed}\nguard_entries=${guardInfo.guard.entries.length}\n`);
    process.stdout.write(`diff_counts=${JSON.stringify(Object.fromEntries(Object.entries(diffFromPrevious).map(([name, value]) => [name, value.count])))}\n`);
    process.stdout.write(`new_source_evidence_entries=${diffFromPrevious.added.count}\nguard_source_evidence_entries=${guardInfo.guard.entries.length}\n`);
  } catch (error) {
    if (checkerInstalled) {
      const checkerPath = path.join(scriptDir, 'pos-shell-qa-freeze-check.mjs');
      try {
        const oldChecker = `${checkerPath}.rollback-${process.pid}`;
        writeFileSync(oldChecker, checkerOriginalBytes, { flag: 'wx' });
        renameSync(oldChecker, checkerPath);
      } catch (rollbackError) {
        error.message += `; checker rollback failed: ${rollbackError.message}`;
      }
    }
    for (const temp of [checkerCandidate, baselineTemp, evidenceTemp]) {
      if (temp && existsSync(temp)) {
        try { unlinkSync(temp); }
        catch (cleanupError) { error.message += `; temporary output cleanup failed: ${cleanupError.message}`; }
      }
    }
    process.stderr.write(`refused: ${error.message}\n`);
    process.exitCode = 2;
  } finally {
    if (exported) {
      try { exported.cleanup(); }
      catch (error) {
        process.stderr.write(`refused: exported commit cleanup failed: ${error.message}\n`);
        process.exitCode = 2;
      }
    }
  }
}

await main();
