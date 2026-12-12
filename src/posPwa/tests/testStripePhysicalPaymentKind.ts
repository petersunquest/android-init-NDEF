import assert from 'node:assert/strict'
import { register } from 'node:module'
import { after, before, describe, it } from 'node:test'
import { Wallet, verifyTypedData } from 'ethers'

const STATE_SYM = Symbol.for('beamio.test.stripePhysicalPaymentState')
const testWallet = Wallet.createRandom()

const prevWindow = (globalThis as Record<string, unknown>).window
;(globalThis as Record<string, unknown>).window = {
	setTimeout: globalThis.setTimeout.bind(globalThis),
	clearTimeout: globalThis.clearTimeout.bind(globalThis),
}

type CapturedIntentBody = {
	cardAddress: string
	buyerEoa: string
	amountFiat6: string
	currency: string
	kind?: string
	businessIdempotencyKey: string
	posAdmin: string
	authorizationSignature: string
	authorizationDeadline: number
	authorizationNonce: string
}

type CapturedAuth = {
	cardAddress: string
	buyerEoa: string
	amountFiat6: string
	currency: string
	kind: string
	businessIdempotencyKey: string
	deadline: number
	nonce: string
}

const testState = {
	privateKeyHex: testWallet.privateKey,
	walletAddress: testWallet.address,
	reqSeq: 0,
	listeners: new Set<(detail: unknown) => void>(),
	capturedIntentBodies: [] as CapturedIntentBody[],
	capturedAuthorizations: [] as CapturedAuth[],
}
;(globalThis as Record<symbol, unknown>)[STATE_SYM] = testState

register('./stripePhysicalPaymentLoader.mjs', import.meta.url)

const { collectStripePhysicalCharge, collectStripePhysicalTopup } = await import(
	'@/utils/stripePhysicalPayment'
)
const { STRIPE_TERMINAL_AUTH_DOMAIN, STRIPE_TERMINAL_AUTH_TYPES } = await import(
	'../src/utils/stripeTerminalAuthorization.ts'
)

after(() => {
	if (prevWindow === undefined) {
		delete (globalThis as Record<string, unknown>).window
	} else {
		;(globalThis as Record<string, unknown>).window = prevWindow
	}
})

for (const kind of ['charge', 'topup'] as const) {
	describe(`stripePhysicalPayment ${kind} kind forwarding`, () => {
		const cardAddress = Wallet.createRandom().address
		const buyerEoa = Wallet.createRandom().address
		let body: CapturedIntentBody | undefined
		let authorization: CapturedAuth | undefined

		before(async () => {
			const call =
				kind === 'charge' ? collectStripePhysicalCharge : collectStripePhysicalTopup
			await call({
				cardAddress,
				buyerEoa,
				amountFiat6: '1250000',
				currency: 'CAD',
			})
			body = testState.capturedIntentBodies.find((entry) => entry.cardAddress === cardAddress)
			authorization = testState.capturedAuthorizations.find(
				(entry) => entry.cardAddress === cardAddress,
			)
		})

		it('a. request body kind exists and equals authorization.kind verbatim', () => {
			assert.ok(body, 'createMerchantCardStripeTerminalPaymentIntent must be called')
			assert.ok(authorization, 'signStripeTerminalAuthorization must be called')
			assert.equal(typeof body.kind, 'string', 'request body kind must be present')
			assert.equal(body.kind, authorization.kind)
		})

		it('b. verifyTypedData over payload reconstructed from request body recovers test wallet', () => {
			assert.ok(body, 'createMerchantCardStripeTerminalPaymentIntent must be called')
			const reconstructed = {
				cardAddress: body.cardAddress,
				buyerEoa: body.buyerEoa,
				amountFiat6: body.amountFiat6,
				currency: body.currency,
				kind: body.kind,
				businessIdempotencyKey: body.businessIdempotencyKey,
				deadline: body.authorizationDeadline,
				nonce: body.authorizationNonce,
			}
			const recovered = verifyTypedData(
				STRIPE_TERMINAL_AUTH_DOMAIN,
				STRIPE_TERMINAL_AUTH_TYPES,
				reconstructed,
				body.authorizationSignature,
			)
			assert.equal(recovered.toLowerCase(), testWallet.address.toLowerCase())
		})

		it('c. negative control: replacing kind with another value recovers a different address', () => {
			assert.ok(body, 'createMerchantCardStripeTerminalPaymentIntent must be called')
			const otherKind = kind === 'charge' ? 'topup' : 'charge'
			const tampered = {
				cardAddress: body.cardAddress,
				buyerEoa: body.buyerEoa,
				amountFiat6: body.amountFiat6,
				currency: body.currency,
				kind: otherKind,
				businessIdempotencyKey: body.businessIdempotencyKey,
				deadline: body.authorizationDeadline,
				nonce: body.authorizationNonce,
			}
			const recovered = verifyTypedData(
				STRIPE_TERMINAL_AUTH_DOMAIN,
				STRIPE_TERMINAL_AUTH_TYPES,
				tampered,
				body.authorizationSignature,
			)
			assert.notEqual(
				recovered.toLowerCase(),
				testWallet.address.toLowerCase(),
				'tampered kind must not recover test wallet',
			)
		})
	})
}
