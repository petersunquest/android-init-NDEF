const STATE_SYM = Symbol.for('beamio.test.stripePhysicalPaymentState')
const REAL_AUTH_URL = new URL('../src/utils/stripeTerminalAuthorization.ts', import.meta.url).href

export async function resolve(specifier, context, nextResolve) {
	if (specifier === '@/api/beamioApi') {
		return { shortCircuit: true, url: 'beamio-test:beamioApi' }
	}
	if (specifier === '@/bridge/cashTreesScanBridge') {
		return { shortCircuit: true, url: 'beamio-test:cashTreesScanBridge' }
	}
	if (specifier === '@/wallet/getPosPrivateKeyHex') {
		return { shortCircuit: true, url: 'beamio-test:getPosPrivateKeyHex' }
	}
	if (specifier === '@/utils/stripeTerminalAuthorization') {
		return { shortCircuit: true, url: 'beamio-test:stripeTerminalAuthorization' }
	}
	if (specifier.startsWith('@/')) {
		const target = new URL(`../src/${specifier.slice(2)}.ts`, import.meta.url).href
		return nextResolve(target, context)
	}
	return nextResolve(specifier, context)
}

export async function load(url, context, nextLoad) {
	if (url === 'beamio-test:beamioApi') {
		return {
			shortCircuit: true,
			format: 'module',
			source: `
const stateKey = Symbol.for('beamio.test.stripePhysicalPaymentState')
export async function createMerchantCardStripeTerminalPaymentIntent(body) {
	globalThis[stateKey].capturedIntentBodies.push(body)
	return {
		paymentIntentId: 'pi_test_synthetic',
		clientSecret: 'cs_test_synthetic',
		publishableKey: 'pk_test_synthetic',
		locationId: 'tml_test_synthetic',
	}
}
export async function pollMerchantCardStripePayment() {
	return {
		status: 'succeeded',
		fulfillmentStatus: 'fulfillment_succeeded',
		txHash: '0x' + '11'.repeat(32),
	}
}
`,
		}
	}

	if (url === 'beamio-test:cashTreesScanBridge') {
		return {
			shortCircuit: true,
			format: 'module',
			source: `
const stateKey = Symbol.for('beamio.test.stripePhysicalPaymentState')
export function hasStripePhysicalPaymentBridge() {
	return true
}
export function newCashTreesScanRequestId() {
	const state = globalThis[stateKey]
	state.reqSeq += 1
	return 'req-test-' + state.reqSeq
}
export function listenStripePhysicalPayment(handler) {
	const state = globalThis[stateKey]
	state.listeners.add(handler)
	return () => {
		state.listeners.delete(handler)
	}
}
export function startStripePhysicalPayment(request) {
	const state = globalThis[stateKey]
	queueMicrotask(() => {
		for (const fn of Array.from(state.listeners)) {
			fn({ requestId: request.requestId, ok: true, paymentIntentId: request.paymentIntentId })
		}
	})
}
export function cancelStripePhysicalPayment() {}
`,
		}
	}

	if (url === 'beamio-test:getPosPrivateKeyHex') {
		return {
			shortCircuit: true,
			format: 'module',
			source: `
const stateKey = Symbol.for('beamio.test.stripePhysicalPaymentState')
export async function getPosPrivateKeyHex() {
	return globalThis[stateKey].privateKeyHex
}
export async function getPosSigningWalletAddress() {
	return globalThis[stateKey].walletAddress
}
export function getProgramCardChargePrivateKeyHex() {
	return globalThis[stateKey].privateKeyHex
}
`,
		}
	}

	if (url === 'beamio-test:stripeTerminalAuthorization') {
		return {
			shortCircuit: true,
			format: 'module',
			source: `
import {
	STRIPE_TERMINAL_AUTH_CHAIN_ID,
	STRIPE_TERMINAL_AUTH_DOMAIN,
	STRIPE_TERMINAL_AUTH_TYPES,
	signStripeTerminalAuthorization as realSignStripeTerminalAuthorization,
} from ${JSON.stringify(REAL_AUTH_URL)}
const stateKey = Symbol.for('beamio.test.stripePhysicalPaymentState')
export { STRIPE_TERMINAL_AUTH_CHAIN_ID, STRIPE_TERMINAL_AUTH_DOMAIN, STRIPE_TERMINAL_AUTH_TYPES }
export async function signStripeTerminalAuthorization(privateKeyHex, value) {
	globalThis[stateKey].capturedAuthorizations.push(value)
	return realSignStripeTerminalAuthorization(privateKeyHex, value)
}
`,
		}
	}

	void STATE_SYM
	return nextLoad(url, context)
}
