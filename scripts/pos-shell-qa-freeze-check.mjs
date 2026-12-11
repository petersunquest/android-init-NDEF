#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXPECTED_GUARD_SHA256,
  EXPECTED_LIST_SHA256,
  START_COMMIT,
  applyRetiredDomainGuard,
  exportCommit,
  readPinnedGuard,
  readPinnedList,
  scanTree,
  sha256,
} from './pos-shell-qa-scan-lib.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(scriptDir, '..');
const EXPECTED_SCAN_LIBRARY_SHA256 = 'ef35f247324103875ea263d829e5d72a43bd46c68c20e63c629995897cd94767';

function parseArgs(args) {
  const parsed = { mode: 'release', root: defaultRoot };
  const seen = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (!['--mode', '--baseline', '--root', '--commit', '--tmp-root'].includes(key)) {
      throw new Error(`unknown argument: ${key}`);
    }
    if (seen.has(key)) throw new Error(`duplicate argument: ${key}`);
    seen.add(key);
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${key} requires a value`);
    const optionName = key.slice(2).replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
    parsed[optionName] = value;
    index += 1;
  }
  if (!['merge', 'release'].includes(parsed.mode)) throw new Error(`unsupported mode: ${parsed.mode}`);
  if (parsed.baseline) throw new Error(`${parsed.mode} mode rejects --baseline; all freeze checks require absolute zero findings`);
  if (parsed.commit && parsed.root !== defaultRoot) throw new Error('--root and --commit cannot be combined');
  if (parsed.tmpRoot && !parsed.commit) throw new Error('--tmp-root requires --commit');
  if (parsed.commit && !/^[0-9a-f]{40}$/i.test(parsed.commit)) throw new Error('--commit must be a full 40-character commit SHA');
  return parsed;
}

function printReport(options, listInfo, guardInfo, result, checkerSha, scannerSha) {
  process.stdout.write(`mode=${options.mode}\n`);
  process.stdout.write(`root=${options.commit ? `git:${options.commit}` : path.resolve(options.root)}\n`);
  process.stdout.write(`checker_sha256=${checkerSha}\n`);
  process.stdout.write(`identifier_list_path=scripts/pos-shell-qa-identifier-list.json\n`);
  process.stdout.write(`identifier_list_sha256=${listInfo.sha256}\n`);
  process.stdout.write(`retired_domain_guard_path=scripts/pos-shell-qa-retired-domain-guard.json\n`);
  process.stdout.write(`retired_domain_guard_sha256=${guardInfo.sha256}\n`);
  process.stdout.write(`scan_library_sha256=${scannerSha}\n`);
  process.stdout.write(`retired_domain_guard_result=${JSON.stringify(result.retiredDomainGuard ?? { entries: guardInfo.guard.entries.length, suppressed: 0, mismatches: [] })}\n`);
  process.stdout.write(`finding_category_counts=${JSON.stringify(Object.fromEntries([...new Set(result.findings.map((x) => x.category))].sort().map((category) => [category, result.findings.filter((x) => x.category === category).length])))}\n`);
  process.stdout.write(`generatedFromCommit=${START_COMMIT}\n`);
  process.stdout.write(`files_visited=${result.visitedFiles}\ntext_files_checked=${result.textFilesChecked}\n`);
  process.stdout.write(`excluded_paths=${JSON.stringify(listInfo.list.excludedPaths)}\n`);
  process.stdout.write(`excluded_files=${JSON.stringify(result.excludedFiles)}\n`);
  process.stdout.write(`binary_skipped=${JSON.stringify(result.binarySkipped)}\n`);
  process.stdout.write(`structural_gate_issues=${JSON.stringify(result.gateIssues)}\n`);
  process.stdout.write(`zip_issues=${JSON.stringify(result.zipIssues)}\n`);
  for (const [shell, zipInfo] of Object.entries(result.zipCounts)) {
    process.stdout.write(`zip_count[${shell}]=${zipInfo.count}\n`);
    process.stdout.write(`zip_sha256[${shell}]=${JSON.stringify(zipInfo.items)}\n`);
  }
  process.stdout.write(`scan_errors=${JSON.stringify(result.errors)}\n`);
}

async function main() {
  let options;
  try { options = parseArgs(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`refused: ${error.message}\n`); process.exit(2); }

  let listInfo;
  try { listInfo = readPinnedList(path.join(scriptDir, 'pos-shell-qa-identifier-list.json')); }
  catch (error) { process.stderr.write(`refused: ${error.message}\n`); process.exit(2); }

  let guardInfo;
  try { guardInfo = readPinnedGuard(path.join(scriptDir, 'pos-shell-qa-retired-domain-guard.json')); }
  catch (error) { process.stderr.write(`refused: ${error.message}\n`); process.exit(2); }
  const checkerSha = sha256(readFileSync(fileURLToPath(import.meta.url)));
  const scannerSha = sha256(readFileSync(path.join(scriptDir, 'pos-shell-qa-scan-lib.mjs')));
  if (scannerSha !== EXPECTED_SCAN_LIBRARY_SHA256) {
    process.stderr.write(`refused: scan library SHA-256 pin mismatch: expected ${EXPECTED_SCAN_LIBRARY_SHA256}; got ${scannerSha}\n`);
    process.exit(2);
  }
  let exported = null;
  let root = path.resolve(options.root);
  try {
    if (options.commit) {
      exported = exportCommit(defaultRoot, options.commit, options.tmpRoot);
      root = exported.root;
    }
    const result = scanTree(root, listInfo.list);
    applyRetiredDomainGuard(result, guardInfo.guard);
    printReport(options, listInfo, guardInfo, result, checkerSha, scannerSha);
    for (const error of result.errors) process.stderr.write(`scan_error\t${error.path}\t${error.issue}\n`);
    if (result.errors.length > 0) {
      process.stderr.write('refused: scan completed with unreadable or unavailable paths\n');
      process.exitCode = 2;
      return;
    }

    for (const item of result.findings) process.stdout.write(`${item.category}\t${item.path}:${item.line}\t${item.identifier}\t${item.lineSha256}\n`);
    process.stdout.write(`findings=${result.findings.length}\n`);
    process.exitCode = result.findings.length === 0 && result.gateIssues.length === 0 ? 0 : 1;
  } catch (error) {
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
