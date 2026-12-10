#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

function parseArgs(argv) {
	const result = { root: 'dist', base: null }
	for (let i = 0; i < argv.length; i += 1) {
		if (argv[i] === '--root' && argv[i + 1]) result.root = argv[++i]
		else if (argv[i] === '--base' && argv[i + 1]) result.base = argv[++i]
		else throw new Error(`unknown or incomplete argument: ${argv[i]}`)
	}
	if (!['/', '/pos/'].includes(result.base)) throw new Error('--base must be / or /pos/')
	return result
}

function walk(dir) {
	return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const full = path.join(dir, entry.name)
		return entry.isDirectory() ? walk(full) : entry.isFile() ? [full] : []
	}).sort()
}

function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex') }
function relative(root, file) { return path.relative(root, file).split(path.sep).join('/') }

try {
	const { root, base } = parseArgs(process.argv.slice(2))
	const absolute = path.resolve(root)
	if (!fs.existsSync(absolute) || !fs.statSync(absolute).isDirectory()) throw new Error(`build directory missing: ${absolute}`)
	const files = walk(absolute)
	const issues = []
	const contents = new Map()
	const filesManifest = []
	if (!files.length) issues.push({ path: '.', issue: 'empty build directory is not valid' })
	for (const file of files) {
		const rel = relative(absolute, file)
		const bytes = fs.readFileSync(file)
		filesManifest.push(`${rel} ${sha256(bytes)}\n`)
		if (rel.endsWith('.map')) issues.push({ path: rel, issue: 'source map is not allowed' })
		if (/(^|\/)(?:sw|service-worker|registersw|workbox[^/]*|serviceworker[^/]*|dev-sw[^/]*)(?:\.[^/]*)?$/i.test(rel)) issues.push({ path: rel, issue: 'service worker artifact is not allowed' })
		if (!bytes.includes(0)) contents.set(rel, bytes.toString('utf8'))
	}
	if (!contents.has('index.html')) issues.push({ path: 'index.html', issue: 'index.html is required' })
	const entryPathPrefix = base === '/' ? 'assets/' : 'assets/'
	const entryCandidates = files.map((file) => relative(absolute, file)).filter((rel) => rel.startsWith(entryPathPrefix) && /^assets\/index-[^/]+\.js$/i.test(rel))
	if (entryCandidates.length !== 1) issues.push({ path: 'assets/', issue: `expected exactly one entry JS for base ${base}; found ${entryCandidates.length}` })
	const entryPath = entryCandidates.length === 1 ? entryCandidates[0] : null
	const expectedRef = entryPath ? (base === '/' ? `/${entryPath}` : `/pos/${entryPath}`) : null
	const html = contents.get('index.html') ?? ''
	const moduleRefs = [...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)].map((match) => match[1])
	if (!entryPath || !moduleRefs.includes(expectedRef)) issues.push({ path: 'index.html', issue: `entry JS reference must be unique and match ${expectedRef ?? 'the base entry path'}` })
	if (moduleRefs.filter((ref) => /^\/?(?:pos\/)?assets\/index-[^/]+\.js$/i.test(ref)).length !== 1) issues.push({ path: 'index.html', issue: 'index.html must reference exactly one entry JS' })

	const domains = [
		{ key: 'beamio.app', re: /(?<![\w.])beamio\.app(?![\w.])/gi },
		{ key: 'www.beamio.app', re: /(?<![\w.])www\.beamio\.app(?![\w.])/gi },
		{ key: 'com.beamio.app.pos', re: /(?<![\w.])com\.beamio\.app\.pos(?![\w.])/gi },
	]
	const allowedCounts = JSON.parse(fs.readFileSync(new URL('./qa-identifier-list.json', import.meta.url), 'utf8')).postBuildDomainAllowlist
	if (!allowedCounts || typeof allowedCounts !== 'object') throw new Error('identifier list postBuildDomainAllowlist is required')
	const observedCounts = Object.fromEntries(domains.map(({ key, re }) => [key, 0]))
	for (const [rel, text] of contents) {
		const matches = domains.flatMap(({ key, re }) => {
			re.lastIndex = 0
			return [...text.matchAll(re)].map((match) => ({ key, start: match.index ?? 0, end: (match.index ?? 0) + match[0].length, value: match[0] }))
		})
		const legacyMatches = [...text.matchAll(/beamio\.app/gi)].map((match) => ({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length }))
		if (legacyMatches.length) {
			if (rel !== entryPath) issues.push({ path: rel, issue: 'beamio.app reference is prohibited outside entry JS' })
			else {
				for (const legacyMatch of legacyMatches) {
					if (!matches.some((match) => legacyMatch.start >= match.start && legacyMatch.end <= match.end)) {
						issues.push({ path: rel, issue: 'unapproved beamio.app reference in entry JS' })
					}
				}
				for (const match of matches) observedCounts[match.key] += 1
			}
		}
		if (base === '/' && /\/pos\//i.test(text)) issues.push({ path: rel, issue: 'root build contains /pos/ reference' })
		if (base === '/pos/' && /\.(?:html|css)$/i.test(rel)) {
			const refs = []
			for (const match of text.matchAll(/(?:src|href)\s*=\s*["']([^"']+)["']/gi)) refs.push(match[1])
			for (const match of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) refs.push(match[1].trim())
			for (const ref of refs) {
				if (ref.startsWith('/') && !ref.startsWith('/pos/')) issues.push({ path: rel, issue: `subpath build contains root resource path ${ref}` })
				if (/^(?:\.\.\/|\.\/)*assets\//i.test(ref)) issues.push({ path: rel, issue: `subpath build contains relative assets/ resource ${ref}` })
			}
		}
		const websocket = /(?:\.\s*WebSocket\b|\bnew\s+WebSocket\s*\(|\bWebSocket\s*\(|\bWebSocket(?:Server|Provider)\b|\b(?:ws|wss):\/\/)/i
		if (websocket.test(text)) issues.push({ path: rel, issue: `WebSocket reference detected: ${text.match(websocket)?.[0] ?? 'unknown'}` })
	}
	for (const { key } of domains) {
		const expected = allowedCounts[key]
		if (!Number.isInteger(expected) || expected < 0) throw new Error(`invalid post-build domain count for ${key}`)
		if (observedCounts[key] !== expected) issues.push({ path: entryPath ?? 'assets/', issue: `${key} occurrence count expected ${expected}, found ${observedCounts[key]}` })
	}
	const output = { verdict: issues.length ? 'FAIL' : 'PASS', base, files: files.length, entryPath, domainOccurrences: observedCounts, manifestSha256: sha256(filesManifest.join('')), issues }
	console.log(JSON.stringify(output, null, 2))
	if (issues.length) process.exitCode = 1
} catch (error) {
	console.error(`post-build-guard: ${error.message}`)
	process.exitCode = 2
}
