import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const START_COMMIT = '4bb05fd36e38e4a8bdb54f0c3895e504b7e1e98f';
export const EXPECTED_LIST_SHA256 = 'a5b83769a3b17f7bd8cd02a9cb758397d6dd6e58a359768220aaa88b242c103f';
export const EXPECTED_GUARD_SHA256 = '105a7e9d5f2106db20d70e018ff5d657fe707e94aab007f9054a23ae69ca3d22';

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function relative(root, full) {
  return path.relative(root, full).split(path.sep).join('/');
}

export function readPinnedList(listPath) {
  const bytes = readFileSync(listPath);
  const actual = sha256(bytes);
  if (actual !== EXPECTED_LIST_SHA256) {
    throw new Error(`identifier list SHA-256 pin mismatch: expected ${EXPECTED_LIST_SHA256}; got ${actual}`);
  }
  const list = JSON.parse(bytes.toString('utf8'));
  if (list.schemaVersion !== 2 || !Array.isArray(list.scope) || !Array.isArray(list.patterns) || !Array.isArray(list.pathRules)) {
    throw new Error('identifier list schema is invalid');
  }
  const pinned = list.embeddedZip?.expectedSha256;
  if (!pinned || !/^[0-9a-f]{64}$/.test(pinned.android ?? '') || !/^[0-9a-f]{64}$/.test(pinned.ios ?? '')) {
    throw new Error('identifier list embeddedZip.expectedSha256 must pin exactly one android and one ios SHA-256');
  }
  return { list, bytes, sha256: actual };
}

export function exclusionReason(relativePath, exclusions, { includeFilePatterns = true } = {}) {
  const rel = relativePath.split(path.sep).join('/');
  const base = path.posix.basename(rel);
  for (const item of exclusions) {
    const excludedPath = item.path;
    if (excludedPath.startsWith('*.')) {
      if (!includeFilePatterns) continue;
      if (['*.apk', '*.ipa', '*.xcarchive'].includes(excludedPath.toLowerCase())) continue;
      if (base.endsWith(excludedPath.slice(1))) return item.reason;
    } else if (excludedPath.endsWith('*')) {
      if (!includeFilePatterns) continue;
      if (base.startsWith(excludedPath.slice(0, -1))) return item.reason;
    } else if (rel === excludedPath || rel.startsWith(`${excludedPath}/`) || (!excludedPath.includes('/') && base === excludedPath)) {
      return item.reason;
    }
  }
  return null;
}

function addFinding(findings, root, rel, category, identifier, line, lineText) {
  findings.push({
    path: rel,
    category,
    identifier,
    line,
    lineSha256: sha256(lineText),
  });
}

export function isPackageException(line, domainIndex, allowlist) {
  const roots = [...new Set(['com.beamio.app', ...allowlist.map((item) => item.toLowerCase())])]
    .sort((a, b) => b.length - a.length).map((item) => item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const packageToken = `(?:${roots.join('|')})(?:\\.[A-Za-z_$][A-Za-z0-9_$]*)*`;
  const contexts = [
    new RegExp(`^\\s*(?:package|import)\\s+(${packageToken})(?=$|[\\s;])`, 'i'),
    new RegExp(`\\b(?:applicationId|namespace|PRODUCT_BUNDLE_IDENTIFIER|CFBundleIdentifier|bundleIdentifier)\\b\\s*[:=]\\s*["']?(${packageToken})`, 'i'),
    new RegExp(`\\bbundleIdentifier\\b[^\\n]*?\\?\\?\\s*["'](${packageToken})`, 'i'),
    new RegExp(`android:(?:name|authorities|targetPackage)\\s*=\\s*["'](${packageToken})`, 'i'),
    new RegExp(`Logger\\s*\\(\\s*subsystem\\s*:\\s*["'](${packageToken})`, 'i'),
    new RegExp(`-keep\\b[^\\n]*?\\bclass\\s+(${packageToken})`, 'i'),
    new RegExp(`<string>\\s*(${packageToken})\\s*</string>`, 'i'),
    new RegExp(`^\\s*(?://|/\\*|\\*|#|<!--)[^\\n]*?\\b(${packageToken})`, 'i'),
  ];
  const hasHostAssignment = /(?:android:host|(?:^|[.\s])hosts?\s*[:=]|(?:^|[.\s])hostname\s*[:=]|components\.host\s*=)/i.test(line);
  if (hasHostAssignment || /(?:[a-z][a-z0-9+.-]*:\/\/|\/\/|@)[^\s"'<>]*com\.beamio\.app/i.test(line)) return null;

  for (const context of contexts) {
    const match = context.exec(line);
    if (!match) continue;
    const valueStart = match.index + match[0].lastIndexOf(match[1]);
    const valueEnd = valueStart + match[1].length;
    if (domainIndex < valueStart + match[1].indexOf('beamio.app') || domainIndex >= valueEnd) continue;
    if (/\.(?:evil|com)(?:\.|$)/i.test(match[1].slice('com.beamio.app'.length))) continue;
    return match[1];
  }

  // Fully-qualified source references are package syntax only when they name a module and type.
  const codeReference = /(?:^|[^A-Za-z0-9_$.'"/])com\.beamio\.app\.[a-z][A-Za-z0-9_]*\.[A-Z][A-Za-z0-9_]*/g;
  for (const match of line.matchAll(codeReference)) {
    const valueStart = match.index + match[0].lastIndexOf('com.beamio.app');
    const valueEnd = match.index + match[0].length;
    if (domainIndex >= valueStart + 'com.'.length && domainIndex < valueEnd && !hasHostAssignment) return match[0].trim();
  }
  return null;
}

const GUARDED_PATHS = new Set([
  'src/android/softPOS/app/src/main/java/com/beamio/app/MainActivity.kt',
  'src/android/softPOS/app/src/main/java/com/beamio/app/embedded/BeamioHostPolicy.kt',
  'src/android/softPOS/app/src/main/java/com/beamio/app/embedded/EmbeddedPwaHost.kt',
  'src/android/softPOS/app/src/test/java/com/beamio/app/embedded/BeamioHostPolicyTest.kt',
  'src/android/softPOS/app/src/test/java/com/beamio/app/embedded/LegacyHostPolicyTest.kt',
  'src/iOS/softPOS/softPOS/BeamioHostPolicy.swift',
  'src/iOS/softPOS/softPOS/BeamioDeepLink.swift',
  'src/iOS/softPOS/softPOS/ContentView.swift',
  'src/iOS/softPOS/CashTrees_iOSTests/BeamioHostPolicyTests.swift',
]);
const GUARD_ROLES = new Set(['MAP_LOCAL', 'CANCEL', 'HOST_SET', 'TEST', 'COMMENT']);

export function readPinnedGuard(guardPath) {
  const bytes = readFileSync(guardPath);
  const actual = sha256(bytes);
  if (actual !== EXPECTED_GUARD_SHA256) {
    throw new Error(`retired-domain guard SHA-256 pin mismatch: expected ${EXPECTED_GUARD_SHA256}; got ${actual}`);
  }
  const guard = JSON.parse(bytes.toString('utf8'));
  if (guard.schemaVersion !== 1 || guard.sourceCommit !== START_COMMIT || !Array.isArray(guard.entries)) {
    throw new Error('retired-domain guard schema or source commit is invalid');
  }
  const seen = new Set();
  for (const [index, item] of guard.entries.entries()) {
    if (!item || !GUARDED_PATHS.has(item.path) || !Number.isInteger(item.line) || item.line < 1
      || !/^[0-9a-f]{64}$/.test(item.lineSha256) || !Number.isInteger(item.count) || item.count < 1
      || !GUARD_ROLES.has(item.role) || typeof item.reason !== 'string' || item.reason.trim() === '') {
      throw new Error(`invalid retired-domain guard entry ${index}`);
    }
    const key = `${item.path}\0${item.line}\0${item.lineSha256}`;
    if (seen.has(key)) throw new Error(`duplicate retired-domain guard entry ${index}`);
    seen.add(key);
  }
  return { guard, bytes, sha256: actual };
}

export function applyRetiredDomainGuard(result, guard) {
  const expected = new Map();
  for (const item of guard.entries) {
    const key = `${item.path}\0${item.lineSha256}`;
    const group = expected.get(key) ?? { count: 0, entries: [] };
    group.count += item.count;
    group.entries.push(item);
    expected.set(key, group);
  }
  const actual = new Map();
  for (const item of result.findings) {
    if (item.category !== 'RETIRED_DOMAIN') continue;
    const key = `${item.path}\0${item.lineSha256}`;
    actual.set(key, (actual.get(key) ?? 0) + 1);
  }
  const matched = new Set();
  const mismatches = [];
  for (const [key, item] of expected) {
    const count = actual.get(key) ?? 0;
    if (count === item.count) matched.add(key);
    else mismatches.push({ path: item.entries[0].path, lineSha256: item.entries[0].lineSha256, approvedCount: item.count, actualCount: count });
  }
  const before = result.findings.length;
  result.findings = result.findings.filter((item) => item.category !== 'RETIRED_DOMAIN' || !matched.has(`${item.path}\0${item.lineSha256}`));
  result.retiredDomainGuard = { entries: guard.entries.length, suppressed: before - result.findings.length, mismatches };
  result.findings.sort((a, b) => a.path.localeCompare(b.path) || a.category.localeCompare(b.category) || a.line - b.line || a.identifier.localeCompare(b.identifier));
  return result;
}

function compileRules(list) {
  return list.patterns.map((rule) => ({ ...rule, matcher: new RegExp(rule.regex, rule.flags ?? 'g') }));
}

function recordTextFindings(root, rel, bytes, rules, list, findings) {
  if (bytes.includes(0)) {
    addFinding(findings, root, rel, 'UNREGISTERED_BINARY', path.extname(rel) || '(no extension)', 0, sha256(bytes));
    return false;
  }
  const text = bytes.toString('utf8');
  const lines = text.split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    for (const rule of rules) {
      rule.matcher.lastIndex = 0;
      for (const match of line.matchAll(rule.matcher)) {
        addFinding(findings, root, rel, rule.id, match[0], lineIndex + 1, line);
      }
    }
    const needle = list.retiredDomain.needle;
    const domainMatcher = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    for (const match of line.matchAll(domainMatcher)) {
      if (!isPackageException(line, match.index, list.retiredDomain.packageAllowlist)) {
        addFinding(findings, root, rel, 'RETIRED_DOMAIN', match[0], lineIndex + 1, line);
      }
    }
  }
  return true;
}

function recordPathFindings(root, rel, list, findings) {
  for (const pathRule of list.pathRules) {
    const regex = new RegExp(pathRule.regex, pathRule.flags ?? 'g');
    const match = regex.exec(rel);
    if (match) addFinding(findings, root, rel, pathRule.id, match[0], 0, rel);
  }
}

function artifactKind(rel) {
  const lower = rel.toLowerCase();
  if (lower.endsWith('.apk')) return 'APK';
  if (lower.endsWith('.ipa')) return 'IPA';
  if (lower.endsWith('.xcarchive')) return 'XCARCHIVE';
  return null;
}

function walkShell(root, shellRoot, list, rules, result) {
  const absoluteShell = path.join(root, shellRoot);
  try {
    if (!statSync(absoluteShell).isDirectory()) throw new Error('scope root is not a directory');
  } catch (error) {
    result.errors.push({ path: shellRoot, issue: `scope root unavailable: ${error.message}` });
    return;
  }
  function walk(abs, rel) {
    const exclusion = exclusionReason(rel, list.excludedPaths);
    if (exclusion) {
      result.excludedFiles.push({ path: rel, reason: exclusion });
      return;
    }
    let info;
    try {
      info = lstatSync(abs);
    } catch (error) {
      result.errors.push({ path: rel, issue: `cannot stat: ${error.message}` });
      return;
    }
    if (info.isSymbolicLink()) {
      result.visitedFiles += 1;
      recordPathFindings(root, rel, list, result.findings);
      addFinding(result.findings, root, rel, 'SYMLINK_IN_SCAN_SCOPE', 'symbolic links are refused to avoid escaping the audited tree', 0, rel);
      if (rel.toLowerCase().endsWith('.zip')) {
        result.zipIssues[shellRoot].push({ path: rel, issue: 'zip symlink is not followed' });
      }
      return;
    }
    const artifact = artifactKind(rel);
    if (artifact) {
      result.visitedFiles += 1;
      recordPathFindings(root, rel, list, result.findings);
      addFinding(result.findings, root, rel, 'ARTIFACT_IN_SOURCE_TREE', artifact, 0, rel);
      return;
    }
    if (info.isDirectory()) {
      let entries;
      try { entries = readdirSync(abs, { withFileTypes: true }); }
      catch (error) { result.errors.push({ path: rel, issue: `cannot read directory: ${error.message}` }); return; }
      for (const entry of entries) walk(path.join(abs, entry.name), `${rel}/${entry.name}`);
      return;
    }
    if (!info.isFile()) return;
    result.visitedFiles += 1;
    recordPathFindings(root, rel, list, result.findings);
    const extension = path.posix.extname(rel).toLowerCase();
    const binary = list.binaryExtensions.find((item) => item.extension === extension);
    if (binary) {
      result.binarySkipped.push({ path: rel, extension, reason: binary.reason, bytes: info.size });
      return;
    }
    let bytes;
    try { bytes = readFileSync(abs); }
    catch (error) { result.errors.push({ path: rel, issue: `cannot read: ${error.message}` }); return; }
    result.textFilesChecked += 1;
    recordTextFindings(root, rel, bytes, rules, list, result.findings);
  }
  walk(absoluteShell, shellRoot);
}

function inspectZipTree(root, shellRoot, list) {
  let count = 0;
  const items = [];
  const issues = [];
  function walk(abs, rel) {
    const excluded = exclusionReason(rel, list.excludedPaths, { includeFilePatterns: false });
    if (excluded) return;
    let info;
    try { info = lstatSync(abs); }
    catch (error) { issues.push({ path: rel, issue: `cannot stat: ${error.message}` }); return; }
    if (info.isSymbolicLink()) {
      if (rel.toLowerCase().endsWith('.zip')) {
        count += 1;
        issues.push({ path: rel, issue: 'zip symlink is refused; target was not followed' });
        items.push({ path: rel, type: 'symlink', sha256: null });
      }
      return;
    }
    if (info.isDirectory()) {
      for (const entry of readdirSync(abs, { withFileTypes: true })) walk(path.join(abs, entry.name), `${rel}/${entry.name}`);
      return;
    }
    if (info.isFile() && rel.toLowerCase().endsWith('.zip')) {
      count += 1;
      items.push({ path: rel, type: 'file', sha256: sha256(readFileSync(abs)) });
    }
  }
  const absRoot = path.join(root, shellRoot);
  try { walk(absRoot, shellRoot); }
  catch (error) { issues.push({ path: shellRoot, issue: `zip traversal failed: ${error.message}` }); }
  return { count, items: items.sort((a, b) => a.path.localeCompare(b.path)), issues };
}

export function scanTree(root, list) {
  const absoluteRoot = path.resolve(root);
  const result = {
    findings: [],
    gateIssues: [],
    errors: [],
    visitedFiles: 0,
    textFilesChecked: 0,
    binarySkipped: [],
    excludedFiles: [],
    zipCounts: {},
    zipIssues: {},
  };
  const rules = compileRules(list);
  for (const shellRoot of list.scope) {
    result.zipIssues[shellRoot] = [];
    walkShell(absoluteRoot, shellRoot, list, rules, result);
    result.zipCounts[shellRoot] = inspectZipTree(absoluteRoot, shellRoot, list);
    result.zipIssues[shellRoot].push(...result.zipCounts[shellRoot].issues);
    const expectedPath = shellRoot === list.scope[0] ? list.embeddedZip.android : list.embeddedZip.ios;
    if (result.zipCounts[shellRoot].count !== 1) {
      result.gateIssues.push({ path: expectedPath, category: 'EMBEDDED_ZIP_COUNT', detail: `found ${result.zipCounts[shellRoot].count}; expected 1` });
    }
    const expected = result.zipCounts[shellRoot].items.find((item) => item.path === expectedPath);
    if (!expected) {
      result.gateIssues.push({ path: expectedPath, category: 'EMBEDDED_ZIP_MISSING', detail: 'expected embedded ZIP is missing or is a symlink' });
    } else if (expected.sha256 !== (shellRoot === list.scope[0] ? list.embeddedZip.expectedSha256.android : list.embeddedZip.expectedSha256.ios)) {
      result.gateIssues.push({ path: expectedPath, category: 'EMBEDDED_ZIP_SHA256', detail: expected.sha256 ?? 'symlink' });
    }
  }
  result.findings.sort((a, b) => a.path.localeCompare(b.path) || a.category.localeCompare(b.category) || a.line - b.line || a.identifier.localeCompare(b.identifier));
  result.excludedFiles.sort((a, b) => a.path.localeCompare(b.path));
  result.binarySkipped.sort((a, b) => a.path.localeCompare(b.path));
  return result;
}

export function exportCommit(repoRoot, commit, tmpRoot = os.tmpdir()) {
  const tempDir = mkdtempSync(path.join(path.resolve(tmpRoot), 'pos-shell-qa-commit-'));
  try {
    const tarPath = path.join(tempDir, 'snapshot.tar');
    const bytes = execFileSync('git', ['archive', '--format=tar', commit, 'src/android/softPOS', 'src/iOS/softPOS'], {
      cwd: repoRoot,
      maxBuffer: 512 * 1024 * 1024,
    });
    writeFileSync(tarPath, bytes, { flag: 'wx' });
    execFileSync('tar', ['-xf', tarPath, '-C', tempDir], { cwd: repoRoot });
    unlinkSync(tarPath);
    return { root: tempDir, cleanup: () => rmSync(tempDir, { recursive: true, force: false }) };
  } catch (error) {
    try { rmSync(tempDir, { recursive: true, force: false }); }
    catch (cleanupError) { error.message += `; temporary export cleanup failed: ${cleanupError.message}`; }
    throw error;
  }
}
