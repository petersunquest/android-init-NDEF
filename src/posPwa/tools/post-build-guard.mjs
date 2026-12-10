#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

function parseArgs(argv) {
	const result = { root: 'dist', base: null }
	for (let index = 0; index < argv.length; index += 1) {
		if (argv[index] === '--root' && argv[index + 1]) result.root = argv[++index]
		else if (argv[index] === '--base' && argv[index + 1]) result.base = argv[++index]
		else throw new Error(`unknown or incomplete argument: ${argv[index]}`)
	}
	if (!['/', '/pos/'].includes(result.base)) throw new Error('--base must be / or /pos/')
	return result
}

function walk(dir) {
	return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const full = path.join(dir, entry.name)
		return entry.isDirectory() ? walk(full) : [full]
	}).sort()
}

function sha256(bytes) {
	return crypto.createHash('sha256').update(bytes).digest('hex')
}

try {
	const { root, base } = parseArgs(process.argv.slice(2))
	const absolute = path.resolve(root)
	if (!fs.existsSync(absolute) || !fs.statSync(absolute).isDirectory()) throw new Error(`build directory missing: ${absolute}`)
	const files = walk(absolute)
	const issues = []
	const filesManifest = []
	const allowedLegacy = ["'beamio.app'", "'www.beamio.app'", '"beamio.app"', '"www.beamio.app"', "'com.beamio.app.pos'", '"com.beamio.app.pos"']
	for (const file of files) {
		const rel = path.relative(absolute, file).split(path.sep).join('/')
		const bytes = fs.readFileSync(file)
		filesManifest.push(`${rel} ${sha256(bytes)}\n`)
		if (rel.endsWith('.map')) issues.push({ path: rel, issue: 'source map is not allowed' })
		if (/(^|\/)(sw|service-worker|registerSW)(\.[^/]*)?$/i.test(rel) || /service-worker|registersw/i.test(rel)) issues.push({ path: rel, issue: 'service worker artifact is not allowed' })
		if (bytes.includes(0)) continue
		let text = bytes.toString('utf8')
		if (base === '/' && text.includes('/pos/')) issues.push({ path: rel, issue: 'root build contains /pos/ reference' })
		if (base === '/pos/') {
			for (const match of text.matchAll(/(?:src|href)=["']([^"']+)["']/g)) {
				const ref = match[1]
				if (ref.startsWith('/') && !ref.startsWith('/pos/')) issues.push({ path: rel, issue: `subpath build contains root path ${ref}` })
			}
		}
		for (const forbidden of ['new WebSocket(', 'WebSocketServer', 'WebSocketProvider', 'ws://', 'wss://']) {
			if (text.includes(forbidden)) issues.push({ path: rel, issue: `WebSocket call marker ${forbidden}` })
		}
		const domainMatches = [...text.matchAll(/beamio\.app/g)].length
		if (domainMatches) {
			let residue = text
			for (const literal of allowedLegacy) residue = residue.split(literal).join('')
			if (residue.includes('beamio.app')) issues.push({ path: rel, issue: 'unexempted beamio.app reference' })
		}
	}
	const output = { verdict: issues.length ? 'FAIL' : 'PASS', base, files: files.length, manifestSha256: sha256(filesManifest.join('')), issues }
	console.log(JSON.stringify(output, null, 2))
	if (issues.length) process.exitCode = 1
} catch (error) {
	console.error(`post-build-guard: ${error.message}`)
	process.exitCode = 2
}
