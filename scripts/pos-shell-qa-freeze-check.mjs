#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(scriptDir, '..');
const list = JSON.parse(await readFile(path.join(scriptDir, 'pos-shell-qa-identifier-list.json'), 'utf8'));
const START_COMMIT = '4bb05fd36e38e4a8bdb54f0c3895e504b7e1e98f';
// This allowlist was emitted by --write-baseline against START_COMMIT. It may only shrink.
const BASELINE_ALLOWLIST = new Set([
  'b40a8777b938dc4f64a7e2363f4c733ef82cd4268f822ca72fc797b912049618',
  '71eaf383b68626d56d00f7330970ddd610bdf002f476440b5c1cd954199e1ec0',
  'd165f3a0c6c0ffdcd3eb133822524f1d1fdc48622c3035015202cc1c794cc010',
  '76776e9cda52ef5ae6eb33374e1a768ff5acac7e26cc2a3b192e5afdff2e7059',
  'fc0a144ac9f1478a2c2fda1fbaaa4adf70cc01d8a7a55f2f6a02e994db7a3563',
  '6c7423437ab9ad187005e9f08b8e43b300c12747a0a0b1a0494dd29c2ea73af7',
  '3c2d7a2a18e6cbbfdea2fe2490d2af65107a8772e38b66fb5f31e1e1f3fdf905',
  'be81799eae82acd159c0bdf16c0a905eb68bd161b8b8485b9a25b4f0957c2e21',
  '6cfb7e4f58a95751b369912543b364b0a581461d57e4193481582488a5ae3a70',
  '69219a70397a03b35412f261e57776e0ee44e784c04d24d977d239b2b642ef94',
  '3b2ac1e2d1324808ed554c8868f30403b0a3ce1bfe6e21ca5ca67dfb593bed26',
  'b3635ba20954a3e177dbf0b5b83a0efcdf386382f128d5b2d7116482c774af7d',
  '297d0d49451fbf0184322a6a1a1c7329d99f854e8038b239632191efe5ee4e5e',
  'b35a46fcd5bfe630dcb56c3fe7786029d152f80e40bcd52bfc909bfe2217d08e',
  'a088a091920b689d63fc479763e87f96c9ae41bd9467ba1a2edae314d158b6ef',
  '1a5c0fd676d6882b7da5ec90fc79e8607bfb7395128ded45965ba483546ba700',
  'b0978e36053d51aa6f9a389c1109e028dfef6c78b91a252847de05ca30a0a6cc',
  '46cf4808956b7e0f3a41800a5f825ad20462a38bd018c23c71ecbee5abe2f84a',
  'ce1acc76fdf4eca232fd5203a58d8977f59ae8d09c853c22576a561e0fe4577a',
  '71644c4bbcdd7b6c4714ae4128539bb6e4ec9a24fef0feaae032608f35b3a86d',
  '13f04fce55e16eb963687ccd618324a9873df125d1bb6e375ce358f36a3ac756',
  '3facea755f4265f8e82954dc72daca74c6a044f46b6017136ebdbe75ff3c6956',
  'e70eea5381953cb06ade1405e5607309c74b98248180ff14a11c4d893c8b891d',
  '3ab47cd01daa42f81d9c72fcb4b68c51aa941e16e47b913b7cdb68d88d718b56',
  '3357cbc7b29c3debf5c3e5762e59a63fa7192347bebbd2e0508239d148d9ddba',
  '35ae6d02a76d9cc2542ee72a0910e6dfe9f7f0bd3a0a1323a535897527fe9ef2',
  '012c9d2d6555898ddfbd035a4847d7a133139ea5ca0ecba816a02205158d54cc',
  'aba494e9b3c7330d795b799c4f05284f3845154fdf9fabd85c98c29407a891ee',
  '26029bfa10b1ea52c3fcee0f80a715d66cece57b6e72fd34aa8c03984368e334',
  'd5919455eb937e8e28c46f6f014f4494ea802d2d3d2b4437f62b1fb56deac474',
  '134b88f98bba077ec4e9876d48c8ccdfc424dacd3cf9b8b9d5613b9fae4c9964',
  'f226527e5ffb4e7d339bdeabba8511f29a49db5c3999b3ccb4f45e9ec6e249eb',
  'a93a76a82f7bba263183571f263d7663238c9baa12ffb53c36b63ab3dbbc1661',
  '0f7059f45fc439de37d0a2ba62d08dc57492533c575b2623c463a8019609da40',
  '4990c798491307f04466410b77c2098707ab8502a5a588e25744ba54eb426179',
  'e173e3b271605ef11dd8906366c20687b7688f4fa052f85a08a3f5b416732c20',
  '11bab31a592490e1768d29b57195049971162969434eb872dca1b0cf72799d6f',
  '25950af686eaab204645ad385ff40ae87c7e2987a01282fb8c0e18d9242054bd',
  '9413c28b0fd9ed38605d8374eb52974075caf1b61e0ac45780eb2aeb149ba925',
  'e8534a767c1680d51a26bc58b1b352314f9df76ef7018a6987b1dc5a30f5f102',
  '542c9a3c7346654767b2c5664e0f24042d724ddb754e5dd3edbe37dfd0ae828f',
  'dcb160590677acee6fe5ba4c63842c2f6294496bd19b3cf745ad0e3af35d2597',
  '40bf7bc4c7f19f9a2c7f981b93394e1c2592f594efb3e20ac600a8c614410d3c',
  'da94719610893d29cce33b29142f788f9fc4973d3107c0e03a38308710f5cd5d',
]);
const textExtensions = new Set(list.textExtensions);
const exclusions = list.excludedPaths.map((entry) => entry.path);
const patterns = list.patterns.map((rule) => ({ ...rule, matcher: new RegExp(rule.regex, rule.flags ?? 'g') }));
let options;
try {
  options = parseArgs(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`refused: ${error.message}\n`);
  process.exit(2);
}
if (BASELINE_ALLOWLIST.size !== 44) {
  process.stderr.write(`refused: embedded baseline allowlist has ${BASELINE_ALLOWLIST.size} unique entries; expected 44\n`);
  process.exit(2);
}

function parseArgs(args) {
  const parsed = { mode: 'release', root: defaultRoot };
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (key === '--mode' || key === '--baseline' || key === '--root' || key === '--write-baseline') {
      const value = args[++index];
      if (!value) throw new Error(`${key} requires a value`);
      parsed[key.slice(2).replaceAll('-', '')] = value;
    } else {
      throw new Error(`unknown argument: ${key}`);
    }
  }
  if (!['merge', 'release'].includes(parsed.mode)) throw new Error(`unsupported mode: ${parsed.mode}`);
  if (parsed.mode === 'release' && parsed.baseline) {
    throw new Error('release mode rejects --baseline; release checks require absolute zero findings');
  }
  if (parsed.writebaseline && (parsed.mode !== 'release' || parsed.baseline)) {
    throw new Error('--write-baseline is only valid without --baseline in release mode');
  }
  if (parsed.mode === 'merge' && !parsed.baseline && !parsed.writebaseline) {
    throw new Error('merge mode requires --baseline');
  }
  return parsed;
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function excluded(relativePath) {
  const segments = relativePath.split(path.sep);
  return exclusions.some((pattern) => {
    if (pattern.startsWith('*.')) return path.basename(relativePath).endsWith(pattern.slice(1));
    if (pattern.endsWith('*')) return path.basename(relativePath).startsWith(pattern.slice(0, -1));
    return segments.includes(pattern) || path.basename(relativePath) === pattern;
  });
}

async function scan() {
  const findings = [];
  async function walk(absolutePath, relativePath) {
    if (excluded(relativePath)) return;
    const info = await stat(absolutePath);
    if (info.isDirectory()) {
      for (const entry of await readdir(absolutePath, { withFileTypes: true })) {
        const childRelative = path.join(relativePath, entry.name);
        if (!excluded(childRelative)) await walk(path.join(absolutePath, entry.name), childRelative);
      }
      return;
    }
    if (!textExtensions.has(path.extname(absolutePath).toLowerCase())) return;
    const content = await readFile(absolutePath, 'utf8');
    const lines = content.split(/\r?\n/);
    for (const rule of patterns) {
      rule.matcher.lastIndex = 0;
      for (const match of content.matchAll(rule.matcher)) {
        const line = content.slice(0, match.index).split('\n').length;
        findings.push({
          path: relativePath.split(path.sep).join('/'),
          category: rule.id,
          identifier: match[0],
          line,
          lineSha256: sha256(lines[line - 1] ?? ''),
        });
      }
    }
  }

  for (const root of list.scope) {
    const absoluteRoot = path.join(options.root, root);
    for (const entry of await readdir(absoluteRoot, { withFileTypes: true })) {
      const relativePath = path.join(root, entry.name);
      if (!excluded(relativePath)) await walk(path.join(absoluteRoot, entry.name), relativePath);
    }
  }

  for (const [platform, relativePath] of Object.entries({ android: list.embeddedZip.android, ios: list.embeddedZip.ios })) {
    const expectedRoot = platform === 'android' ? 'src/android/softPOS' : 'src/iOS/softPOS';
    const zipCount = await countZipFiles(path.join(options.root, expectedRoot));
    if (zipCount !== 1) findings.push({
      path: relativePath, category: 'EMBEDDED_ZIP_COUNT', identifier: `found ${zipCount}; expected 1`, line: 0,
      lineSha256: sha256(`found ${zipCount}; expected 1`),
    });
    const zipBytes = await readFile(path.join(options.root, relativePath));
    const zipSha = sha256(zipBytes);
    if (zipSha !== list.embeddedZip.expectedSha256) findings.push({
      path: relativePath, category: 'EMBEDDED_ZIP_SHA256', identifier: zipSha, line: 0,
      lineSha256: sha256(zipSha),
    });
  }
  return findings;
}

async function countZipFiles(root) {
  let count = 0;
  async function visit(directory, relativeDirectory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relativePath = path.join(relativeDirectory, entry.name);
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!excluded(relativePath)) await visit(absolutePath, relativePath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.zip')) {
        count += 1;
      }
    }
  }
  await visit(root, root);
  return count;
}

function baselineKey(item) {
  return sha256([item.path, item.category, item.identifier, item.lineSha256].join('\0'));
}

async function writeBaseline(findings) {
  if (execFileSync('git', ['rev-parse', 'HEAD'], { cwd: options.root, encoding: 'utf8' }).trim() !== START_COMMIT) {
    throw new Error(`baseline generation requires HEAD ${START_COMMIT}`);
  }
  if (findings.length !== 44) throw new Error(`baseline generation requires exactly 44 current findings; found ${findings.length}`);
  const outputPath = path.resolve(options.writebaseline);
  try {
    await stat(outputPath);
    throw new Error(`refusing to overwrite existing baseline: ${outputPath}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const baseline = {
    schemaVersion: 1,
    generatedFromCommit: START_COMMIT,
    policy: 'Entries are allowlisted in the checker and may only be removed; adding any entry requires separate approval and a reviewed checker change.',
    findings,
  };
  await writeFile(outputPath, `${JSON.stringify(baseline, null, 2)}\n`, { flag: 'wx' });
  process.stdout.write(`baseline_written=${outputPath}\nfindings=${findings.length}\n`);
  process.stdout.write(`allowlist_keys=${JSON.stringify(findings.map(baselineKey), null, 2)}\n`);
}

const findings = await scan();
if (options.writebaseline) {
  await writeBaseline(findings);
  process.exit(0);
}

if (options.mode === 'merge') {
  const baselinePath = path.resolve(options.baseline);
  const baseline = JSON.parse(await readFile(baselinePath, 'utf8'));
  if (baseline.generatedFromCommit !== START_COMMIT || !Array.isArray(baseline.findings)) {
    throw new Error(`invalid baseline metadata or findings: ${baselinePath}`);
  }
  const baselineKeys = new Set(baseline.findings.map(baselineKey));
  if (baselineKeys.size !== baseline.findings.length) {
    throw new Error(`baseline contains duplicate entries: ${baselinePath}`);
  }
  const unapprovedBaselineEntries = [...baselineKeys].filter((key) => !BASELINE_ALLOWLIST.has(key));
  if (unapprovedBaselineEntries.length > 0) {
    throw new Error(`baseline contains ${unapprovedBaselineEntries.length} unapproved additions; baseline may only shrink`);
  }
  const currentKeys = new Set(findings.map(baselineKey));
  const added = findings.filter((item) => !baselineKeys.has(baselineKey(item)));
  const stale = baseline.findings.filter((item) => !currentKeys.has(baselineKey(item)));
  for (const item of added) process.stdout.write(`NEW\t${item.category}\t${item.path}:${item.line}\t${item.identifier}\t${item.lineSha256}\n`);
  process.stdout.write(`mode=merge\ncurrent_findings=${findings.length}\nnew_findings=${added.length}\nstale_baseline_entries=${stale.length}\n`);
  if (stale.length > 0) process.stdout.write(`stale_baseline_entries_may_be_removed=${stale.length}\n`);
  process.exitCode = added.length === 0 ? 0 : 1;
} else {
  for (const item of findings) process.stdout.write(`${item.category}\t${item.path}:${item.line}\t${item.identifier}\t${item.lineSha256}\n`);
  process.stdout.write(`mode=release\nfindings=${findings.length}\n`);
  process.exitCode = findings.length === 0 ? 0 : 1;
}
