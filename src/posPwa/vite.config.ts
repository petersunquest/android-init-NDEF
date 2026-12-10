import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'node:path'

/** `/` for https://pos.conet.network ; default `/pos/` for https://beamio.ca/pos/ */
const base = process.env.POS_PWA_BASE ?? '/pos/'

export default defineConfig({
	// Keep service-worker tooling out; POS updates are Embedded OTA only
	// (`update.json` + `BeamioPOS-*.zip`), not Service Worker autoUpdate.
	plugins: [react()],
	base,
	resolve: {
		alias: [
			{ find: '@conet.project/chat-sdk/envelope', replacement: path.resolve(__dirname, './src/vendor/beamio-chat-sdk/envelope.ts') },
			{ find: '@conet.project/chat-sdk/nodes', replacement: path.resolve(__dirname, './src/vendor/beamio-chat-sdk/nodes.ts') },
			{ find: '@conet.project/chat-sdk/protocol', replacement: path.resolve(__dirname, './src/vendor/beamio-chat-sdk/protocol.ts') },
			{ find: '@conet.project/chat-sdk/types', replacement: path.resolve(__dirname, './src/vendor/beamio-chat-sdk/types.ts') },
			{ find: '@conet.project/chat-sdk/voice-reorder', replacement: path.resolve(__dirname, './src/vendor/beamio-chat-sdk/voice-reorder.ts') },
			{ find: /^@conet\.project\/chat-sdk\/worker$/, replacement: path.resolve(__dirname, './src/vendor/beamio-chat-sdk/worker/entry.ts') },
			{ find: '@conet.project/chat-sdk', replacement: path.resolve(__dirname, './src/vendor/beamio-chat-sdk/index.ts') },
			{ find: '@', replacement: path.resolve(__dirname, './src') },
		],
	},
	build: {
		target: ['es2020', 'edge88', 'firefox78', 'chrome87', 'safari14'],
	},
})
