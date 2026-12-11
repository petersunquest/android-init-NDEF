#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXPECTED_GUARD_SHA256,
  EXPECTED_LIST_SHA256,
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
const defaultRoot = path.resolve(scriptDir, '..');
const EXPECTED_SCAN_LIBRARY_SHA256 = '59e829a4a74cdba90f2f9f7474b281fd026036d05a2bdb7a6c09aad8d831d2f4';
const oneTimeRegeneration = '第二次一次性重生成，经总协调 11:55Z 准；此后只准减';
const regenerationHistory = [
  { approvedAt: '2026-12-11T10:37Z', fromEntries: 44, toEntries: 82 },
  { approvedAt: '2026-12-11T11:55Z', fromEntries: 82, toEntries: 85 },
];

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
  if (parsed.mode === 'release' && parsed.baseline) throw new Error('release mode rejects --baseline; release checks require absolute zero findings');
  if (parsed.commit && parsed.root !== defaultRoot) throw new Error('--root and --commit cannot be combined');
  if (parsed.tmpRoot && !parsed.commit) throw new Error('--tmp-root requires --commit');
  if (parsed.commit && !/^[0-9a-f]{40}$/i.test(parsed.commit)) throw new Error('--commit must be a full 40-character commit SHA');
  if (parsed.mode === 'merge' && !parsed.baseline) throw new Error('merge mode requires --baseline');
  return parsed;
}

function countKeys(findings) {
  const counts = new Map();
  for (const item of findings) {
    const key = baselineKey(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function validateBaseline(baseline, baselinePath, ruleVersion) {
  if (!baseline || baseline.schemaVersion !== 3 || baseline.generatedFromCommit !== START_COMMIT || !Array.isArray(baseline.findings)
    || baseline.oneTimeRegeneration !== oneTimeRegeneration
    || JSON.stringify(baseline.regenerationHistory) !== JSON.stringify(regenerationHistory)
    || !baseline.ruleVersion || Object.keys(ruleVersion).some((key) => baseline.ruleVersion[key] !== ruleVersion[key])
    || Object.keys(baseline.ruleVersion ?? {}).length !== Object.keys(ruleVersion).length
    || !baseline.diffFromPrevious || typeof baseline.diffFromPrevious !== 'object'
    || !['retained', 'added', 'rekeyed', 'removed'].every((name) => {
      const section = baseline.diffFromPrevious[name];
      return section && Number.isInteger(section.count) && Array.isArray(section.entries) && section.entries.length === section.count;
    })
    || !Array.isArray(baseline.annotations)) {
    throw new Error(`invalid baseline metadata or findings: ${baselinePath}`);
  }
  for (const [index, item] of baseline.findings.entries()) {
    if (!item || typeof item.path !== 'string' || typeof item.category !== 'string' || typeof item.identifier !== 'string'
      || !Number.isInteger(item.line) || !/^[0-9a-f]{64}$/.test(item.lineSha256)) {
      throw new Error(`invalid baseline finding at index ${index}: ${baselinePath}`);
    }
  }
  const findingKeys = new Set(baseline.findings.map(baselineKey));
  const annotationKeys = new Set();
  for (const [index, annotation] of baseline.annotations.entries()) {
    if (!annotation || typeof annotation.key !== 'string' || typeof annotation.note !== 'string'
      || !findingKeys.has(annotation.key) || annotationKeys.has(annotation.key)) {
      throw new Error(`invalid baseline annotation at index ${index}: ${baselinePath}`);
    }
    annotationKeys.add(annotation.key);
  }
}

function printReport(options, listInfo, guardInfo, result, checkerSha, scannerSha, baselineInfo = null) {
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
  if (baselineInfo) {
    process.stdout.write(`baseline_path=${baselineInfo.path}\nbaseline_sha256=${baselineInfo.sha256}\nbaseline_generatedFromCommit=${baselineInfo.generatedFromCommit}\nbaseline_entries=${baselineInfo.entries}\n`);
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
  const ruleVersion = {
    identifierListSha256: listInfo.sha256,
    retiredDomainGuardSha256: guardInfo.sha256,
    checkerSha256: checkerSha,
    scanLibrarySha256: scannerSha,
  };

  let baselineInfo = null;
  let baseline = null;
  if (options.mode === 'merge') {
    try {
      const baselinePath = path.resolve(options.baseline);
      const bytes = readFileSync(baselinePath);
      baseline = JSON.parse(bytes.toString('utf8'));
      validateBaseline(baseline, baselinePath, ruleVersion);
      baselineInfo = {
        path: baselinePath,
        sha256: sha256(bytes),
        generatedFromCommit: baseline.generatedFromCommit,
        entries: baseline.findings.length,
      };
    } catch (error) {
      process.stderr.write(`refused: ${error.message}\n`);
      process.exit(2);
    }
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
    printReport(options, listInfo, guardInfo, result, checkerSha, scannerSha, baselineInfo);
    for (const error of result.errors) process.stderr.write(`scan_error\t${error.path}\t${error.issue}\n`);
    if (result.errors.length > 0) {
      process.stderr.write('refused: scan completed with unreadable or unavailable paths\n');
      process.exitCode = 2;
      return;
    }

    if (options.mode === 'merge') {
      const allowedCounts = new Map();
      for (const key of ALLOWLIST_KEYS) allowedCounts.set(key, (allowedCounts.get(key) ?? 0) + 1);
      const baselineCounts = countKeys(baseline.findings);
      const invalid = [...baselineCounts].filter(([key, count]) => count > (allowedCounts.get(key) ?? 0));
      if (invalid.length > 0) {
        process.stderr.write(`refused: baseline contains ${invalid.reduce((sum, [, count]) => sum + count, 0)} entries outside embedded allowlist; baseline may only shrink\n`);
        process.exitCode = 2;
        return;
      }
      const currentCounts = countKeys(result.findings);
      const additions = [];
      for (const item of result.findings) {
        const key = baselineKey(item);
        const alreadyAccountedFor = additions.filter((entry) => baselineKey(entry) === key).length;
        if (alreadyAccountedFor + (baselineCounts.get(key) ?? 0) >= (currentCounts.get(key) ?? 0)) continue;
        additions.push(item);
      }
      const stale = [];
      for (const item of baseline.findings) {
        const key = baselineKey(item);
        const alreadyAccountedFor = stale.filter((entry) => baselineKey(entry) === key).length;
        if (alreadyAccountedFor + (currentCounts.get(key) ?? 0) < (baselineCounts.get(key) ?? 0)) stale.push(item);
      }
      for (const item of additions) process.stdout.write(`NEW\t${item.category}\t${item.path}:${item.line}\t${item.identifier}\t${item.lineSha256}\n`);
      process.stdout.write(`current_findings=${result.findings.length}\nnew_findings=${additions.length}\nstale_baseline_entries=${stale.length}\n`);
      if (stale.length > 0) process.stdout.write(`stale_baseline_entries_may_be_removed=${stale.length}\n`);
      process.exitCode = additions.length === 0 && result.gateIssues.length === 0 ? 0 : 1;
    } else {
      for (const item of result.findings) process.stdout.write(`${item.category}\t${item.path}:${item.line}\t${item.identifier}\t${item.lineSha256}\n`);
      process.stdout.write(`findings=${result.findings.length}\n`);
      process.exitCode = result.findings.length === 0 && result.gateIssues.length === 0 ? 0 : 1;
    }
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

// BEGIN GENERATED ALLOWLIST_KEYS
const ALLOWLIST_KEYS = [
  "b40a8777b938dc4f64a7e2363f4c733ef82cd4268f822ca72fc797b912049618",
  "71eaf383b68626d56d00f7330970ddd610bdf002f476440b5c1cd954199e1ec0",
  "24c04e2b1fb180cb985c6d45d2ec59dde5343fd6776b3cbd2cc88050320de2bc",
  "9d37213dbb5a3def0d62da0bab5a7466a734919ceb913469461137b70c427e0f",
  "837dac95e5f757372939aaf17bd505daf24783449a9743d4a1690b2e0322b105",
  "76776e9cda52ef5ae6eb33374e1a768ff5acac7e26cc2a3b192e5afdff2e7059",
  "fc0a144ac9f1478a2c2fda1fbaaa4adf70cc01d8a7a55f2f6a02e994db7a3563",
  "2c08cc01187ab34cc49fcc35a1dc07aae579a75f711375e0c1a51fda46f5c49c",
  "4ac0ed2c6feb335bb7387081143e762704f1dbb04bbc4c028e6a00d75ff6c741",
  "5bf02e8e49555dea8d2e1fb4c82053be9cab4d98b8448ee32ce283060bbd65c3",
  "5bf02e8e49555dea8d2e1fb4c82053be9cab4d98b8448ee32ce283060bbd65c3",
  "5bf02e8e49555dea8d2e1fb4c82053be9cab4d98b8448ee32ce283060bbd65c3",
  "3c2d7a2a18e6cbbfdea2fe2490d2af65107a8772e38b66fb5f31e1e1f3fdf905",
  "be81799eae82acd159c0bdf16c0a905eb68bd161b8b8485b9a25b4f0957c2e21",
  "6cfb7e4f58a95751b369912543b364b0a581461d57e4193481582488a5ae3a70",
  "69219a70397a03b35412f261e57776e0ee44e784c04d24d977d239b2b642ef94",
  "3b2ac1e2d1324808ed554c8868f30403b0a3ce1bfe6e21ca5ca67dfb593bed26",
  "b3635ba20954a3e177dbf0b5b83a0efcdf386382f128d5b2d7116482c774af7d",
  "297d0d49451fbf0184322a6a1a1c7329d99f854e8038b239632191efe5ee4e5e",
  "0c009ffa30e7362364d6deee576b6b1226ecee3cacff3fbc236e91dfa97b9b07",
  "a8e41bfa7f9ffc3776c7bc663566943f63c51c408cf0a9ed14d8a6fa5cbee726",
  "f5851e65028d4e401de4707c2377b05af9eda220056b58af1ab0373664bd4fc4",
  "77563520609d6d0eeadc82d5f43cfe09f7b57661b1ab9ef4ba6919bdd241fe5a",
  "696c5c7aa394421e82f9dfee2148a7f13bb7a31b8a6b689ea73eda35f520c3f9",
  "b03a874aa2e610cbe52cbce33f52c17cd8829ba91de71c8c23e4c353f833fd9b",
  "0153ef4badfadd13fb89a570b316a007dba7e3f0bca71e63d06454fa20640742",
  "ff7d8c5412af625bcfe89dc56593954a8dd90ea8c3553de534e0fa4ae23de989",
  "3ecc4b36f1a14744a0bf67707492a94eb2a2801171bc8714aaebe97fa3a4b615",
  "d7bea7f9a00b12ea56137ac3f57ea8e61449d8536552b97f5426e503060ac78b",
  "7b2a08c3d70930a633cc73c977854a0dff4c36811f860080f58348a300b92fca",
  "46cf4808956b7e0f3a41800a5f825ad20462a38bd018c23c71ecbee5abe2f84a",
  "61a8d2b7b66dcc63dd73a94048216ca1e13f93e55e0c7311b48bf128e79c8a8c",
  "f876e3c17fcbb0a4c2eb1c4261f79d48733128965c321123309891fbb9923d9a",
  "576e8ebfd61e7638c6359ca503765223d8122cef8f2c9a84fe4f60d92a07374d",
  "ce1acc76fdf4eca232fd5203a58d8977f59ae8d09c853c22576a561e0fe4577a",
  "9cc6a8587b91d21e4db1d39a904bcfd2b258ae786dac4d428b1b2e6ad1119b49",
  "71644c4bbcdd7b6c4714ae4128539bb6e4ec9a24fef0feaae032608f35b3a86d",
  "5761c4460661486c14621955e6e25b7c6042aebd6d55578d54263f6dba1e110e",
  "5761c4460661486c14621955e6e25b7c6042aebd6d55578d54263f6dba1e110e",
  "5215bd5840c2fcea563a2137cbd8ea3c8a804d1f8a4b90ef766bb02899fa98df",
  "13f04fce55e16eb963687ccd618324a9873df125d1bb6e375ce358f36a3ac756",
  "3facea755f4265f8e82954dc72daca74c6a044f46b6017136ebdbe75ff3c6956",
  "e70eea5381953cb06ade1405e5607309c74b98248180ff14a11c4d893c8b891d",
  "3ab47cd01daa42f81d9c72fcb4b68c51aa941e16e47b913b7cdb68d88d718b56",
  "3357cbc7b29c3debf5c3e5762e59a63fa7192347bebbd2e0508239d148d9ddba",
  "35ae6d02a76d9cc2542ee72a0910e6dfe9f7f0bd3a0a1323a535897527fe9ef2",
  "012c9d2d6555898ddfbd035a4847d7a133139ea5ca0ecba816a02205158d54cc",
  "aba494e9b3c7330d795b799c4f05284f3845154fdf9fabd85c98c29407a891ee",
  "020baeb87a7ee015fcebf1eab6db26ddbc77a62a77f28becf27f305bb97a0675",
  "9b71dab0b5ab9fa7be0403ba989018ac052078f7e4b56ebcecb42b7688597cab",
  "e1abca1a672270588e450f0d35131206ef39d6a20baef7a9924fbd829807ee84",
  "089ee72f5c5fc4923bc85e06bfb09a72541ff0bd0689df8ce0ad2cfe85fda238",
  "d6d3825e12719352dc573b994a254323ff94d4f8dd9f2b682b5af8afa1293522",
  "7e86e122136092453dd2fb1c4dbc1aa377e9c93bcc4ad1e0f83311da75d49a60",
  "393a57aaf578cd96b78e3526e84261bd639f3b02e2e2a7ace7d0d0dbb11f6310",
  "12f595a1a2fdf8c14e5b70ad341e01f7fb81c42b54833e8c491196eaaa71235e",
  "0a057c6e89b17d74293bb8e026975f5725537202b79490aa3133f577de1f9c42",
  "ff0d9dfa837c723c9680aafd7d8a93c6ffe38d4d1b4b66be7a65463c6c3528bd",
  "456b14e8e2cd1c87b7af3fa3c6206387a08763f1264fec355a8a013c4469f2c0",
  "c5d9eb1b3e28dece604091a57c742bbbef604a4013a73ee4898c7751a92d2c26",
  "bd4bba0512ffd24283ff0ed4c4ae2f39b4e239024a380a06acae70dd8fc91b97",
  "cf3cfe2bacd93421bd356564422607c53eae2a583c142eaf01eaeeb16e4c70e3",
  "9f187fde14899f422ef9333fabad3dc93ed64f9bd86ed077c0cf8174ef39bb76",
  "92cfd5414e38e761afcb6fba0e8c05d6ceea391876fe83aba205330145f114fa",
  "0f7059f45fc439de37d0a2ba62d08dc57492533c575b2623c463a8019609da40",
  "4990c798491307f04466410b77c2098707ab8502a5a588e25744ba54eb426179",
  "e173e3b271605ef11dd8906366c20687b7688f4fa052f85a08a3f5b416732c20",
  "11bab31a592490e1768d29b57195049971162969434eb872dca1b0cf72799d6f",
  "25950af686eaab204645ad385ff40ae87c7e2987a01282fb8c0e18d9242054bd",
  "9413c28b0fd9ed38605d8374eb52974075caf1b61e0ac45780eb2aeb149ba925",
  "23f7859f50f5ac8e3dd08977d19572e0c4dd6f5d70bdefb2e3eb759c01c4c48d",
  "23f7859f50f5ac8e3dd08977d19572e0c4dd6f5d70bdefb2e3eb759c01c4c48d",
  "e8534a767c1680d51a26bc58b1b352314f9df76ef7018a6987b1dc5a30f5f102",
  "90b4e5395e3e6d9a5c8868b06ba20d9cddf7047de548979c1181a5dc08a01eb8",
  "542c9a3c7346654767b2c5664e0f24042d724ddb754e5dd3edbe37dfd0ae828f",
  "dcb160590677acee6fe5ba4c63842c2f6294496bd19b3cf745ad0e3af35d2597",
  "b6cd7aeb1abe354650d39a50c5cdcea946b845944ee9334a763b02a5ff81a7ad",
  "36899139f74b3d549a10871f532db7899ec73dceacee784aba30de4c0a3411d0",
  "137323a444a879a3c6ab13f1f713ab4d87023942f66d73717c36fa6cc4dd47e9",
  "40bf7bc4c7f19f9a2c7f981b93394e1c2592f594efb3e20ac600a8c614410d3c",
  "da94719610893d29cce33b29142f788f9fc4973d3107c0e03a38308710f5cd5d",
  "52341fec4983017e7aee0f466b9a64687b1578558941f5a53a1d17139602554c",
  "5dd7b9f786abed638932775c3126e16a2ce5ee82f42136ad0591314f32f5e770",
  "5dd7b9f786abed638932775c3126e16a2ce5ee82f42136ad0591314f32f5e770",
  "5dd7b9f786abed638932775c3126e16a2ce5ee82f42136ad0591314f32f5e770"
];
// END GENERATED ALLOWLIST_KEYS

await main();
