#!/usr/bin/env node
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '../../..')
const LIST_PATH = path.join(SCRIPT_DIR, 'qa-identifier-list.json')
const EXPECTED_LIST_SHA256 = '332f424ee7ead519546873435b81cefcf70a82be4404fa8a7f1896295d14b320'

function sha256(data) {
	return crypto.createHash('sha256').update(data).digest('hex')
}

function parseArgs(argv) {
	const options = {}
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]
		if (arg === '--commit' || arg === '--dir' || arg === '--tmp-root') {
			if (!argv[i + 1]) throw new Error(`${arg} requires a value`)
			options[arg.slice(2)] = argv[++i]
		} else {
			throw new Error(`unknown argument: ${arg}`)
		}
	}
	if (Boolean(options.commit) === Boolean(options.dir)) throw new Error('pass exactly one of --commit or --dir')
	if (options.commit && !options['tmp-root']) throw new Error('--tmp-root is required with --commit')
	return options
}

function listFiles(root) {
	const out = []
	function visit(dir) {
		for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, item.name)
			if (item.isDirectory()) visit(full)
			else if (item.isFile()) out.push(full)
		}
	}
	visit(root)
	return out.sort()
}

function relative(root, full) {
	return path.relative(root, full).split(path.sep).join('/')
}

function readJson(file) {
	return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function exportCommit(commit, tmpRoot) {
	fs.mkdirSync(tmpRoot, { recursive: true })
	const archiveDir = fs.mkdtempSync(path.join(tmpRoot, 'qa-freeze-'))
	const tarPath = path.join(archiveDir, 'source.tar')
	const tarBytes = execFileSync('git', ['archive', '--format=tar', commit, 'src/posPwa'], { cwd: REPO_ROOT, maxBuffer: 512 * 1024 * 1024 })
	fs.writeFileSync(tarPath, tarBytes)
	execFileSync('tar', ['-xf', tarPath, '-C', archiveDir])
	fs.unlinkSync(tarPath)
	return { root: archiveDir, cleanup: () => fs.rmSync(archiveDir, { recursive: true, force: true }) }
}

function sourceTreeHash(commit, repoRoot) {
	try {
		return execFileSync('git', ['rev-parse', `${commit}:src/posPwa/src/vendor/beamio-chat-sdk`], { cwd: repoRoot, encoding: 'utf8' }).trim()
	} catch {
		return null
	}
}

function treeManifest(root) {
	const vendorRoot = path.join(root, 'src/posPwa/src/vendor/beamio-chat-sdk')
	if (!fs.existsSync(vendorRoot)) return { count: 0, aggregate: null }
	const rows = listFiles(vendorRoot)
		.filter((file) => !file.endsWith('/UPSTREAM.lock.json'))
		.map((file) => `${relative(vendorRoot, file)} ${sha256(fs.readFileSync(file))}\n`)
	return { count: rows.length, aggregate: sha256(rows.join('')) }
}

function main() {
	const options = parseArgs(process.argv.slice(2))
	const listBytes = fs.readFileSync(LIST_PATH)
	const listHash = sha256(listBytes)
	if (listHash !== EXPECTED_LIST_SHA256) throw new Error(`identifier list pin mismatch: got ${listHash}`)
	const identifiers = JSON.parse(listBytes.toString('utf8'))
	let root = options.dir ? path.resolve(options.dir) : null
	let exported = null
	if (options.commit) {
		exported = exportCommit(options.commit, path.resolve(options['tmp-root']))
		root = exported.root
	}
	const files = listFiles(root)
	const selectedPrefix = 'src/posPwa/'
	const scope = new Set([
		'src/posPwa/package.json', 'src/posPwa/package-lock.json', 'src/posPwa/index.html',
		'src/posPwa/vite.config.ts', 'src/posPwa/tsconfig.json', 'src/posPwa/tsconfig.app.json',
		'src/posPwa/tsconfig.node.json', 'src/posPwa/tailwind.config.js', 'src/posPwa/postcss.config.js',
	])
	const scanned = files.filter((file) => {
		const rel = relative(root, file)
		if (!rel.startsWith(selectedPrefix)) return false
		if (identifiers.excludedTools.includes(rel)) return false
		if (rel.startsWith('src/posPwa/tests/')) return false
		return scope.has(rel) || rel.startsWith('src/posPwa/src/') || rel.startsWith('src/posPwa/public/')
	})
	const exempt = identifiers.excludedTools.map((rel) => {
		const file = path.join(root, rel)
		return { path: rel, sha256: fs.existsSync(file) ? sha256(fs.readFileSync(file)) : null }
	})
	const binarySkipped = []
	const expectedBinaries = new Map(identifiers.binarySkipped.map((item) => [item.path, item]))
	const hits = []
	const pathHits = []
	const issues = []
	const exemptMatches = []
	const counts = new Map()
	const decoded = new Map()

	for (const file of scanned) {
		const rel = relative(root, file)
		const bytes = fs.readFileSync(file)
		if (bytes.includes(0)) {
			const expected = expectedBinaries.get(rel)
			const actual = { path: rel, bytes: bytes.length, sha256: sha256(bytes) }
			binarySkipped.push(actual)
			if (!expected || expected.bytes !== actual.bytes || expected.sha256 !== actual.sha256) issues.push({ path: rel, issue: 'unregistered or changed binary file' })
			continue
		}
		decoded.set(rel, bytes.toString('utf8'))
	}
	for (const expected of identifiers.binarySkipped) {
		if (!binarySkipped.some((item) => item.path === expected.path)) issues.push({ path: expected.path, issue: 'registered binary missing or not binary' })
	}

	const pathRegex = new RegExp(identifiers.pathRules.G06, 'i')
	for (const file of files) {
		const rel = relative(root, file)
		if (rel.startsWith(selectedPrefix) && !identifiers.excludedTools.includes(rel) && pathRegex.test(rel.slice(selectedPrefix.length))) {
			pathHits.push({ path: rel, rule: 'G06' })
		}
	}

	const compiled = Object.entries(identifiers.rules).map(([rule, config]) => [rule, config.patterns.map((pattern) => new RegExp(pattern, 'g'))])
	for (const [rel, text] of decoded) {
		const lines = text.split(/\r?\n/)
		for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
			const line = lines[lineIndex]
			for (const [rule, regexes] of compiled) for (const regex of regexes) {
				regex.lastIndex = 0
				for (const match of line.matchAll(regex)) hits.push({ path: rel, line: lineIndex + 1, rule, match: match[0] })
			}
			const domain = identifiers.g09Domain
			if (line.includes(domain.needle)) {
				const exemption = domain.exemptions.find((item) => item.path === rel && line.trim() === item.literal)
				if (exemption) exemptMatches.push({ path: rel, line: lineIndex + 1, literal: exemption.literal })
				else hits.push({ path: rel, line: lineIndex + 1, rule: 'G09', match: domain.needle })
			}
			if (rel.startsWith('src/posPwa/src/') || rel === 'src/posPwa/package.json') {
				for (const token of identifiers.g08Forbidden) if (line.includes(token)) hits.push({ path: rel, line: lineIndex + 1, rule: 'G08', match: token })
			}
			if (hits.some((item) => item.path === rel && item.line === lineIndex + 1)) counts.set(rel, (counts.get(rel) ?? 0) + hits.filter((item) => item.path === rel && item.line === lineIndex + 1).length)
		}
	}

	const posRoot = path.join(root, 'src/posPwa')
	const pkgPath = path.join(posRoot, 'package.json')
	const lockPath = path.join(posRoot, 'package-lock.json')
	const vitePath = path.join(posRoot, 'vite.config.ts')
	const appConfigPath = path.join(posRoot, 'tsconfig.app.json')
	const pkg = readJson(pkgPath)
	const lock = readJson(lockPath)
	const vite = fs.readFileSync(vitePath, 'utf8')
	const tsconfig = readJson(appConfigPath)
	const scripts = pkg.scripts ?? {}
	if (files.some((file) => /^src\/posPwa\/scripts\/test[^/]*\.ts$/i.test(relative(root, file)))) issues.push({ path: 'src/posPwa/scripts', issue: 'G07 offline tests remain under scripts/' })
	if (Object.keys(scripts).some((name) => name !== 'check:qa' && /qa|mock|debug/i.test(name))) issues.push({ path: 'src/posPwa/package.json', issue: 'G07 build script name contains qa/mock/debug' })
	if (scripts.build !== 'tsc -b && vite build' || scripts['build:root'] !== 'POS_PWA_BASE=/ tsc -b && POS_PWA_BASE=/ vite build') issues.push({ path: 'src/posPwa/package.json', issue: 'G07 formal build commands changed from approved pair' })
	if (pkg.dependencies?.['@conet.project/chat-sdk'] !== undefined) issues.push({ path: 'src/posPwa/package.json', issue: 'G07 local chat-sdk dependency remains' })
	if (JSON.stringify(lock).includes('file:') || JSON.stringify(lock).includes('link:') || lock.packages?.['node_modules/@conet.project/chat-sdk'] || lock.packages?.['src/vendor/beamio-chat-sdk']) issues.push({ path: 'src/posPwa/package-lock.json', issue: 'G07 file/link dependency remains' })
	if (tsconfig.include?.some((entry) => /tests|scripts|tools/.test(entry))) issues.push({ path: 'src/posPwa/tsconfig.app.json', issue: 'G07 include contains tests/scripts/tools' })
	const testRefs = /(?:from\s*|import\s*\(|require\s*\()\s*['"][^'\"]*(?:tests\/|\.\.\/tests\/)/
	for (const rel of ['src/posPwa/src', 'src/posPwa/index.html', 'src/posPwa/vite.config.ts', 'src/posPwa/tsconfig.app.json']) {
		const dir = path.join(root, rel)
		if (!fs.existsSync(dir)) continue
		const targets = fs.statSync(dir).isDirectory() ? listFiles(dir) : [dir]
		for (const file of targets) {
			if (file === LIST_PATH || file.endsWith('qa-freeze-check.mjs')) continue
			const raw = fs.readFileSync(file)
			if (!raw.includes(0) && testRefs.test(raw.toString('utf8'))) issues.push({ path: relative(root, file), issue: 'G07 tests directory is referenced by production configuration/source' })
		}
	}
	const aliasOk = vite.includes("@conet.project/chat-sdk") && vite.includes('beamio-chat-sdk') && JSON.stringify(tsconfig.compilerOptions?.paths ?? {}).includes('beamio-chat-sdk')
	if (!aliasOk) issues.push({ path: 'src/posPwa/vite.config.ts', issue: 'G07 chat-sdk source aliases missing' })

	const vendorLockPath = path.join(posRoot, 'src/vendor/beamio-chat-sdk/UPSTREAM.lock.json')
	if (!fs.existsSync(vendorLockPath)) issues.push({ path: 'src/posPwa/src/vendor/beamio-chat-sdk/UPSTREAM.lock.json', issue: 'G07 upstream lock missing' })
	else {
		const upstream = readJson(vendorLockPath)
		const actual = treeManifest(root)
		if (upstream.fileCount !== actual.count || upstream.filesSha256 !== actual.aggregate) issues.push({ path: 'src/posPwa/src/vendor/beamio-chat-sdk/UPSTREAM.lock.json', issue: 'vendor source tree aggregate mismatch' })
		if (options.commit && sourceTreeHash(upstream.sourceCommit, REPO_ROOT) !== upstream.gitTree) issues.push({ path: 'src/posPwa/src/vendor/beamio-chat-sdk/UPSTREAM.lock.json', issue: 'recorded source git tree mismatch' })
	}

	for (const item of hits) counts.set(item.path, (counts.get(item.path) ?? 0) + 1)
	const topFiles = [...counts].map(([file, hitCount]) => ({ path: file, hits: hitCount })).sort((a, b) => b.hits - a.hits || a.path.localeCompare(b.path)).slice(0, 20)
	const totalHits = hits.length
	const result = {
		verdict: totalHits === 0 && pathHits.length === 0 && issues.length === 0 ? 'PASS' : 'FAIL',
		totalHits,
		pathHits: { total: pathHits.length, items: pathHits },
		scripts: { issues },
		binarySkipped: binarySkipped.sort((a, b) => a.path.localeCompare(b.path)),
		exempt: [...exempt, ...exemptMatches],
		topFiles,
		listSha256: listHash,
		hits,
	}
	console.log(JSON.stringify(result, null, 2))
	if (exported) exported.cleanup()
	if (result.verdict !== 'PASS') process.exitCode = 1
}

try { main() } catch (error) {
	console.error(`qa-freeze-check: ${error.message}`)
	process.exitCode = 2
}
