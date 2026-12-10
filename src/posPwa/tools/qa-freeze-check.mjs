#!/usr/bin/env node
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '../../..')
const LIST_PATH = path.join(SCRIPT_DIR, 'qa-identifier-list.json')
const EXPECTED_LIST_SHA256 = '62a4cb4aa3e1c89b306a353f142b8743dc1fc11001348c1928770e2775419455'

function sha256(data) { return crypto.createHash('sha256').update(data).digest('hex') }
function sha1(data) { return crypto.createHash('sha1').update(data).digest() }

function parseArgs(argv) {
	const options = {}
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]
		if (arg === '--commit' || arg === '--dir' || arg === '--tmp-root') {
			if (!argv[i + 1]) throw new Error(`${arg} requires a value`)
			options[arg.slice(2)] = argv[++i]
		} else throw new Error(`unknown argument: ${arg}`)
	}
	if (Boolean(options.commit) === Boolean(options.dir)) throw new Error('pass exactly one of --commit or --dir')
	if (options.commit && !options['tmp-root']) throw new Error('--tmp-root is required with --commit')
	return options
}

function relative(root, full) { return path.relative(root, full).split(path.sep).join('/') }

function listFiles(root, mode) {
	const out = []
	function visit(dir) {
		for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, item.name)
			const rel = relative(root, full)
			if (item.isDirectory()) {
				if (mode === 'dir' && rel === '.git') continue
				if (mode === 'dir' && rel === 'src/posPwa/node_modules') continue
				visit(full)
			} else if (item.isFile()) out.push(full)
		}
	}
	visit(root)
	return out.sort()
}

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')) }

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

function gitTreeHash(root) {
	function tree(dir) {
		const rows = []
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			if (dir === root && entry.name === 'UPSTREAM.lock.json') continue
			const full = path.join(dir, entry.name)
			if (entry.isDirectory()) rows.push({ name: entry.name, isDir: true, mode: '40000', oid: tree(full) })
			else if (entry.isFile()) {
				const bytes = fs.readFileSync(full)
				const executable = (fs.statSync(full).mode & 0o111) !== 0
				const mode = executable ? '100755' : '100644'
				const oid = sha1(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]))
				rows.push({ name: entry.name, isDir: false, mode, oid })
			}
		}
		rows.sort((a, b) => {
			const left = Buffer.from(a.name + (a.isDir ? '/' : ''))
			const right = Buffer.from(b.name + (b.isDir ? '/' : ''))
			return Buffer.compare(left, right)
		})
		const chunks = []
		for (const row of rows) chunks.push(Buffer.from(`${row.mode} ${row.name}\0`), row.oid)
		return sha1(Buffer.concat([Buffer.from(`tree ${Buffer.concat(chunks).length}\0`), ...chunks]))
	}
	return tree(root).toString('hex')
}

function vendorManifest(root) {
	const vendorRoot = path.join(root, 'src/posPwa/src/vendor/beamio-chat-sdk')
	if (!fs.existsSync(vendorRoot)) return { count: 0, aggregate: null, gitTree: null }
	const files = []
	function visit(dir) {
		for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, item.name)
			if (item.isDirectory()) visit(full)
			else if (item.isFile() && item.name !== 'UPSTREAM.lock.json') files.push(full)
		}
	}
	visit(vendorRoot)
	files.sort((a, b) => relative(vendorRoot, a).localeCompare(relative(vendorRoot, b)))
	const rows = files.map((file) => `${relative(vendorRoot, file)} ${sha256(fs.readFileSync(file))}\n`)
	return { count: files.length, aggregate: sha256(rows.join('')), gitTree: gitTreeHash(vendorRoot) }
}

function localDependency(value) {
	return typeof value === 'string' && (/^(?:file|link):/i.test(value) || /^(?:\.\.?\/|\\)/.test(value))
}

function localResolution(value) {
	return typeof value === 'string' && (localDependency(value) || !/^[a-z][a-z0-9+.-]*:/i.test(value))
}

function main() {
	const options = parseArgs(process.argv.slice(2))
	const listBytes = fs.readFileSync(LIST_PATH)
	const listHash = sha256(listBytes)
	if (listHash !== EXPECTED_LIST_SHA256) throw new Error(`identifier list pin mismatch: got ${listHash}`)
	const identifiers = JSON.parse(listBytes.toString('utf8'))
	let root = options.dir ? path.resolve(options.dir) : null
	let exported = null
	const mode = options.commit ? 'commit' : 'dir'
	if (options.commit) { exported = exportCommit(options.commit, path.resolve(options['tmp-root'])); root = exported.root }
	const files = listFiles(root, mode)
	const issues = []
	const hits = []
	const pathHits = []
	const exemptMatches = []
	const binarySkipped = []
	const decoded = new Map()
	const selectedPrefix = 'src/posPwa/'
	const packageRootNodeModules = 'src/posPwa/node_modules/'
	const excludedTools = new Set(identifiers.excludedTools)
	const sourceRoots = ['src/posPwa/src/', 'src/posPwa/public/']
	const configFiles = new Set([
		'src/posPwa/package.json', 'src/posPwa/package-lock.json', 'src/posPwa/index.html',
		'src/posPwa/vite.config.ts', 'src/posPwa/tsconfig.json', 'src/posPwa/tsconfig.app.json',
		'src/posPwa/tsconfig.node.json', 'src/posPwa/tailwind.config.js', 'src/posPwa/postcss.config.js',
	])
	if (mode === 'commit' && files.some((file) => relative(root, file).split('/').includes('node_modules'))) {
		issues.push({ path: 'src/posPwa', issue: 'G07 --commit tree contains node_modules' })
	}
	const scanFiles = files.filter((file) => {
		const rel = relative(root, file)
		if (!rel.startsWith(selectedPrefix) || excludedTools.has(rel) || rel.startsWith('src/posPwa/tests/')) return false
		if (mode === 'dir' && rel.startsWith(packageRootNodeModules)) return false
		return configFiles.has(rel) || sourceRoots.some((prefix) => rel.startsWith(prefix)) || rel.startsWith('src/posPwa/scripts/')
	})
	const filesByRoot = {
		'src/posPwa/src/': scanFiles.filter((file) => relative(root, file).startsWith('src/posPwa/src/')).length,
		'src/posPwa/public/': scanFiles.filter((file) => relative(root, file).startsWith('src/posPwa/public/')).length,
		'src/posPwa/config': scanFiles.filter((file) => configFiles.has(relative(root, file))).length,
		'src/posPwa/scripts/': scanFiles.filter((file) => relative(root, file).startsWith('src/posPwa/scripts/')).length,
	}
	for (const [name, count] of Object.entries({ 'src/posPwa/src/': 1, 'src/posPwa/public/': 1, 'src/posPwa/config': 1 })) {
		if (filesByRoot[name] < count) issues.push({ path: name, issue: 'scan root below nonzero minimum' })
	}
	const expectedBinaries = new Map(identifiers.binarySkipped.map((item) => [item.path, item]))
	for (const file of scanFiles) {
		const rel = relative(root, file)
		const bytes = fs.readFileSync(file)
		if (bytes.includes(0)) {
			const expected = expectedBinaries.get(rel)
			const actual = { path: rel, bytes: bytes.length, sha256: sha256(bytes) }
			binarySkipped.push(actual)
			if (!expected || expected.bytes !== actual.bytes || expected.sha256 !== actual.sha256) issues.push({ path: rel, issue: 'unregistered or changed binary file' })
		} else decoded.set(rel, bytes.toString('utf8'))
	}
	for (const expected of identifiers.binarySkipped) if (!binarySkipped.some((item) => item.path === expected.path)) issues.push({ path: expected.path, issue: 'registered binary missing or not binary' })

	const pathRegex = new RegExp(identifiers.pathRules.G06, 'i')
	for (const file of files) {
		const rel = relative(root, file)
		if (mode === 'dir' && rel.startsWith(packageRootNodeModules)) continue
		if (rel.startsWith(selectedPrefix) && !excludedTools.has(rel) && pathRegex.test(rel.slice(selectedPrefix.length))) pathHits.push({ path: rel, rule: 'G06' })
		if (rel.startsWith('src/posPwa/scripts/') && /\.(?:ts|tsx|js|mjs|cjs)$/i.test(rel)) issues.push({ path: rel, issue: 'G07 code file prohibited under scripts/' })
	}

	const compiled = Object.entries(identifiers.rules).map(([rule, config]) => [rule, config.patterns.map((pattern) => new RegExp(pattern, 'g'))])
	const g08Files = new Set(['src/posPwa/index.html', 'src/posPwa/vite.config.ts'])
	for (const [rel, text] of decoded) {
		const lines = text.split(/\r?\n/)
		for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
			const line = lines[lineIndex]
			for (const [rule, regexes] of compiled) for (const regex of regexes) {
				regex.lastIndex = 0
				for (const match of line.matchAll(regex)) hits.push({ path: rel, line: lineIndex + 1, rule, match: match[0] })
			}
			const domain = identifiers.g09Domain
			if (line.toLowerCase().includes(domain.needle.toLowerCase())) {
				const exemption = domain.exemptions.find((item) => item.path === rel && line.trim().toLowerCase() === item.literal.toLowerCase())
				if (exemption) exemptMatches.push({ path: rel, line: lineIndex + 1, literal: line.trim() })
				else hits.push({ path: rel, line: lineIndex + 1, rule: 'G09', match: line.match(/beamio\.app/i)?.[0] ?? domain.needle })
			}
			if (rel.startsWith('src/posPwa/src/') || rel === 'src/posPwa/package.json' || g08Files.has(rel)) {
				for (const token of identifiers.g08Forbidden) if (line.toLowerCase().includes(token.toLowerCase())) hits.push({ path: rel, line: lineIndex + 1, rule: 'G08', match: token })
			}
		}
	}

	const posRoot = path.join(root, 'src/posPwa')
	const pkgPath = path.join(posRoot, 'package.json')
	const lockPath = path.join(posRoot, 'package-lock.json')
	const vitePath = path.join(posRoot, 'vite.config.ts')
	const appConfigPath = path.join(posRoot, 'tsconfig.app.json')
	const pkg = readJson(pkgPath)
	const lock = readJson(lockPath)
	const scripts = pkg.scripts ?? {}
	const buildScripts = Object.keys(scripts).filter((name) => name.startsWith('build'))
	if (buildScripts.some((name) => !['build', 'build:root'].includes(name)) || !['build', 'build:root'].every((name) => buildScripts.includes(name))) issues.push({ path: 'src/posPwa/package.json', issue: 'G07 only build and build:root scripts are permitted' })
	if (Object.values(scripts).some((script) => /(?:^|\s)--mode(?:=|\s|$)/.test(script))) issues.push({ path: 'src/posPwa/package.json', issue: 'G07 --mode is prohibited in scripts' })
	if (Object.keys(scripts).some((name) => name !== 'check:qa' && /qa|mock|debug/i.test(name))) issues.push({ path: 'src/posPwa/package.json', issue: 'G07 build script name contains qa/mock/debug' })
	if (scripts.build !== 'tsc -b && vite build' || scripts['build:root'] !== 'POS_PWA_BASE=/ tsc -b && POS_PWA_BASE=/ vite build') issues.push({ path: 'src/posPwa/package.json', issue: 'G07 formal build commands changed from approved pair' })
	for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
		for (const [name, value] of Object.entries(pkg[section] ?? {})) if (localDependency(value)) issues.push({ path: 'src/posPwa/package.json', section, dependency: name, issue: 'G07 local dependency value' })
	}
	for (const [name, entry] of Object.entries(lock.packages ?? {})) {
		if (entry?.link === true) issues.push({ path: 'src/posPwa/package-lock.json', package: name, issue: 'G07 package-lock link is true' })
		if (typeof entry?.resolved === 'string' && localResolution(entry.resolved)) issues.push({ path: 'src/posPwa/package-lock.json', package: name, resolved: entry.resolved, issue: 'G07 local package-lock resolution' })
	}
	const appConfig = readJson(appConfigPath)
	if (appConfig.include?.some((entry) => /tests|scripts|tools/i.test(entry))) issues.push({ path: 'src/posPwa/tsconfig.app.json', issue: 'G07 include contains tests/scripts/tools' })
	const testRefs = /(?:\bfrom\s*|\bimport\s*\(|\bimport\s*|\brequire\s*\()\s*['"][^'\"]*(?:tests\/|\.\.\/tests\/)/i
	const viteTestsRef = /(?:tests\/|['"]tests['"]|['"]\.\.\/tests(?:\/|['"]))/i
	for (const rel of ['src/posPwa/src', 'src/posPwa/index.html', 'src/posPwa/vite.config.ts', 'src/posPwa/tsconfig.app.json']) {
		const target = path.join(root, rel)
		if (!fs.existsSync(target)) continue
		const targets = fs.statSync(target).isDirectory() ? listFiles(target, mode) : [target]
		for (const file of targets) {
			const name = relative(root, file)
			if (excludedTools.has(name) || name.endsWith('qa-freeze-check.mjs')) continue
			const raw = fs.readFileSync(file)
			if (!raw.includes(0)) {
				const text = raw.toString('utf8')
				if (testRefs.test(text) || (name === 'src/posPwa/vite.config.ts' && viteTestsRef.test(text)) || (name === 'src/posPwa/index.html' && /<script\b[^>]*\bsrc\s*=\s*['"][^'"]*tests\//i.test(text))) issues.push({ path: name, issue: 'G07 tests directory is referenced by production source/configuration' })
			}
		}
	}
	const aliasOk = fs.readFileSync(vitePath, 'utf8').includes('@conet.project/chat-sdk') && JSON.stringify(appConfig.compilerOptions?.paths ?? {}).includes('beamio-chat-sdk')
	if (!aliasOk) issues.push({ path: 'src/posPwa/vite.config.ts', issue: 'G07 chat-sdk source aliases missing' })
	const vendorLockPath = path.join(posRoot, 'src/vendor/beamio-chat-sdk/UPSTREAM.lock.json')
	if (!fs.existsSync(vendorLockPath)) issues.push({ path: 'src/posPwa/src/vendor/beamio-chat-sdk/UPSTREAM.lock.json', issue: 'G07 upstream lock missing' })
	else {
		const upstream = readJson(vendorLockPath)
		const actual = vendorManifest(root)
		if (upstream.fileCount !== actual.count || upstream.filesSha256 !== actual.aggregate || upstream.gitTree !== actual.gitTree) issues.push({ path: 'src/posPwa/src/vendor/beamio-chat-sdk/UPSTREAM.lock.json', issue: 'vendor tree or file aggregate mismatch' })
	}

	const result = {
		verdict: hits.length === 0 && pathHits.length === 0 && issues.length === 0 ? 'PASS' : 'FAIL',
		filesScanned: scanFiles.length,
		filesByRoot,
		totalHits: hits.length,
		pathHits: { total: pathHits.length, items: pathHits },
		scripts: { issues },
		binarySkipped: binarySkipped.sort((a, b) => a.path.localeCompare(b.path)),
		exempt: exemptMatches,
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
