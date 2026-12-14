import { posReadFetch, PosBackendUnavailableError } from '@/api/posReadFetch'
import { Interface } from 'ethers'
import { ACCOUNT_REGISTRY, BEAMIO_API, CONET_RPC, CONET_RPC_FALLBACK } from '@/constants'
import type { PosLedgerSnapshot } from '@/utils/posLedgerMetrics'
import { parsePosLedgerResponse } from '@/utils/posLedgerMetrics'
import {
	parseMerchantActiveIssuedCouponRow,
	type MerchantActiveIssuedCoupon,
} from '@/utils/couponMetadata'
import type {
	CardAdminInfoResponse,
	MyPosAddressResponse,
	TerminalProfile,
	UIDAssetsResult,
} from '@/types/pos'
import { parseUIDAssetsResponse } from '@/utils/readBalanceAssets'
import {
	parseCardMetadataMembershipRows,
	type MetadataTierRow,
} from '@/utils/beamioPaymentRouting'
import { isPlausibleEvmAddress } from '@/utils/evmAddress'
import { parsePointSystemEnabledFromMetadata } from '@/utils/pointSystemMetadata'

export type MerchantCardStripeTerminalIntent = {
	paymentIntentId: string
	clientSecret: string
	publishableKey: string
	locationId: string
}

export async function fetchMerchantCardStripeStatus(cardAddress: string): Promise<{
	connected: boolean
	linked: boolean
	chargesEnabled?: boolean
	detailsSubmitted?: boolean
	topupEnabled?: boolean
}> {
	const res = await fetch(`${BEAMIO_API}/api/merchantCardStripe/status`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ cardAddress }),
	})
	const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
	if (!res.ok) throw new Error(String(json.error ?? `Stripe status failed (HTTP ${res.status})`))
	return {
		connected: json.connected === true,
		linked: json.linked === true,
		chargesEnabled: json.chargesEnabled === true,
		detailsSubmitted: json.detailsSubmitted === true,
		topupEnabled: typeof json.topupEnabled === 'boolean' ? json.topupEnabled : undefined,
	}
}

export type PosRewardPtTopupResult = {
	success: boolean
	hash?: string
	targetCard?: string
	userEOA?: string
	pointsOut0?: string
	error?: string
}

export async function relayPosRewardPtTopup(body: {
	targetCard: string
	userEOA: string
	terminalOperator: string
	terminalCard: string
	sameStoreBurn13: string
	peerUsdcCredited6: string
	pointsFromPeerUsdc6: string
	minTotalPointsOut0: string
	deadline: number
	nonce: string
	peers: Array<{ cardAddress: string; burn13: string; usdcOut6: string }>
}): Promise<PosRewardPtTopupResult> {
	const res = await fetch(`${BEAMIO_API}/api/posRewardPtTopup`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
	})
	const json = (await res.json().catch(() => ({}))) as PosRewardPtTopupResult
	if (!res.ok || json.success !== true) {
		throw new Error(String(json.error ?? `Reward PT top-up failed (HTTP ${res.status})`))
	}
	return json
}

export async function createMerchantCardStripeTerminalPaymentIntent(body: {
	cardAddress: string
	buyerEoa: string
	amountFiat6: string
	currency: string
	kind?: 'topup' | 'membership' | 'charge'
	businessIdempotencyKey: string
	posAdmin: string
	authorizationSignature: string
	authorizationDeadline: number
	authorizationNonce: string
}): Promise<MerchantCardStripeTerminalIntent> {
	const res = await fetch(`${BEAMIO_API}/api/merchantCardStripe/createTerminalPaymentIntent`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ ...body, kind: body.kind ?? 'topup' }),
	})
	const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
	if (!res.ok || typeof json.paymentIntentId !== 'string' || typeof json.clientSecret !== 'string') {
		throw new Error(String(json.error ?? `Stripe Terminal setup failed (HTTP ${res.status})`))
	}
	return {
		paymentIntentId: json.paymentIntentId,
		clientSecret: json.clientSecret,
		publishableKey: String(json.publishableKey ?? ''),
		locationId: String(json.locationId ?? ''),
	}
}

export async function fetchMerchantCardStripeTerminalConnectionToken(cardAddress: string): Promise<{
	secret: string
	locationId: string
}> {
	const res = await fetch(`${BEAMIO_API}/api/merchantCardStripe/connectionToken`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ cardAddress }),
	})
	const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
	if (!res.ok || typeof json.secret !== 'string') {
		throw new Error(String(json.error ?? `Stripe Terminal connection failed (HTTP ${res.status})`))
	}
	return { secret: json.secret, locationId: String(json.locationId ?? '') }
}

export async function pollMerchantCardStripePayment(paymentIntentId: string): Promise<{
	status: string
	fulfillmentStatus?: string
	txHash?: string
	error?: string
}> {
	const res = await fetch(`${BEAMIO_API}/api/merchantCardStripe/poll`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ sessionId: paymentIntentId }),
	})
	const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
	if (!res.ok) throw new Error(String(json.error ?? `Stripe payment status failed (HTTP ${res.status})`))
	return {
		status: String(json.status ?? 'unknown'),
		fulfillmentStatus: typeof json.fulfillmentStatus === 'string' ? json.fulfillmentStatus : undefined,
		txHash: typeof json.txHash === 'string' ? json.txHash : undefined,
		error: typeof json.error === 'string' ? json.error : undefined,
	}
}

const registryIface = new Interface([
	'function isAccountNameAvailable(string name) view returns (bool)',
])

function parseProfiles(body: unknown): TerminalProfile[] {
	if (!body || typeof body !== 'object') return []
	const results = (body as { results?: unknown }).results
	if (!Array.isArray(results)) return []
	return results
		.map((row) => {
			if (!row || typeof row !== 'object') return null
			const o = row as Record<string, unknown>
			return {
				accountName: String(o.username ?? o.accountName ?? '').trim() || undefined,
				username: String(o.username ?? '').trim() || undefined,
				first_name: String(o.first_name ?? o.firstName ?? '').trim() || undefined,
				last_name: String(o.last_name ?? o.lastName ?? '').trim() || undefined,
				image: String(o.image ?? '').trim() || undefined,
				address: String(o.address ?? '').trim() || undefined,
			} satisfies TerminalProfile
		})
		.filter(Boolean) as TerminalProfile[]
}

export async function searchUsersByCardOwnerOrAdmin(
	keyword: string,
	extraCardAddresses: string[] = [],
): Promise<TerminalProfile[] | null> {
	const kw = keyword.trim().toLowerCase()
	if (kw.length < 2) return []
	try {
		const params = new URLSearchParams({ keyward: kw })
		const extra = extraCardAddresses
			.map((a) => a.trim())
			.filter((a) => a.startsWith('0x') && a.length >= 42)
		if (extra.length) params.set('extraCardAddresses', extra.join(','))
		const res = await posReadFetch(`${BEAMIO_API}/api/search-users-by-card-owner-or-admin?${params}`)
		if (!res.ok) return null
		const json = await res.json()
		return parseProfiles(json)
	} catch {
		return null
	}
}

export async function searchUsers(keyword: string): Promise<TerminalProfile[] | null> {
	const kw = keyword.trim().toLowerCase()
	if (kw.length < 2) return []
	try {
		const params = new URLSearchParams({ keyward: kw })
		const res = await posReadFetch(`${BEAMIO_API}/api/search-users?${params}`)
		if (!res.ok) return null
		const json = await res.json()
		return parseProfiles(json)
	} catch {
		return null
	}
}

export async function isBeamioAccountNameAvailable(normalizedHandle: string): Promise<boolean | null> {
	const name = normalizedHandle.trim()
	if (!name || !/^[a-zA-Z0-9_.]{3,20}$/.test(name)) return false
	const data = registryIface.encodeFunctionData('isAccountNameAvailable', [name])
	const payload = JSON.stringify({
		jsonrpc: '2.0',
		method: 'eth_call',
		params: [{ to: ACCOUNT_REGISTRY, data }, 'latest'],
		id: 1,
	})
	for (const rpc of [CONET_RPC, CONET_RPC_FALLBACK]) {
		try {
			const res = await fetch(rpc, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: payload,
			})
			if (!res.ok) continue
			const json = await res.json()
			if (json.error) continue
			const hex = String(json.result ?? '')
			if (!hex || hex === '0x') continue
			const decoded = registryIface.decodeFunctionResult('isAccountNameAvailable', hex)
			return Boolean(decoded[0])
		} catch {
			continue
		}
	}
	return null
}

export async function addUser(params: {
	accountName: string
	wallet: string
	signMessage: string
	recover?: Array<{ hash: string; encrypto: string }>
}): Promise<{ ok: boolean; error?: string }> {
	try {
		const res = await fetch(`${BEAMIO_API}/api/addUser`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				accountName: params.accountName,
				wallet: params.wallet,
				signMessage: params.signMessage,
				recover: params.recover ?? [],
			}),
		})
		const json = await res.json().catch(() => ({}))
		if (!res.ok) {
			return { ok: false, error: String((json as { error?: string }).error ?? `HTTP ${res.status}`) }
		}
		return { ok: true }
	} catch (e) {
		return { ok: false, error: e instanceof Error ? e.message : 'Network error' }
	}
}

/** Deterministic "no card" answer for an unbound terminal (HTTP 404, exact server message). */
export const POS_NO_MERCHANT_CARD_ERROR = 'No merchant card registered for this terminal in DB'

/**
 * Returns null ONLY for the deterministic "terminal has no merchant card" answer
 * (HTTP 404 with the exact server error). Any other HTTP error, non-JSON body, network
 * failure or timeout throws [PosBackendUnavailableError]: an outage must never read as
 * "not bound".
 */
export async function fetchMyPosAddress(wallet: string): Promise<MyPosAddressResponse | null> {
	const params = new URLSearchParams({ wallet })
	let res: Response
	try {
		res = await posReadFetch(`${BEAMIO_API}/api/myPosAddress?${params}`)
	} catch (e) {
		throw new PosBackendUnavailableError(`myPosAddress: ${e instanceof Error ? e.message : String(e)}`)
	}
	if (!res.ok) {
		if (res.status === 404) {
			let body: { ok?: boolean; error?: unknown } | null = null
			try {
				body = (await res.json()) as { ok?: boolean; error?: unknown }
			} catch {
				body = null
			}
			if (body?.ok === false && body.error === POS_NO_MERCHANT_CARD_ERROR) return null
		}
		throw new PosBackendUnavailableError(`myPosAddress: HTTP ${res.status}`)
	}
	try {
		return (await res.json()) as MyPosAddressResponse
	} catch {
		throw new PosBackendUnavailableError('myPosAddress: invalid JSON')
	}
}

export type PosCardBindingItem = {
	cardAddress: string
	isActive: boolean
	txHash?: string | null
	terminalMetadata?: unknown | null
}

export async function fetchMyPosAddresses(wallet: string): Promise<PosCardBindingItem[] | null> {
	try {
		const params = new URLSearchParams({ wallet })
		const res = await posReadFetch(`${BEAMIO_API}/api/myPosAddresses?${params}`)
		if (!res.ok) return null
		const json = (await res.json()) as { ok?: boolean; items?: PosCardBindingItem[] }
		if (json?.ok === false || !Array.isArray(json.items)) return null
		return json.items
	} catch {
		return null
	}
}

export async function setActivePosAddress(
	wallet: string,
	cardAddress: string,
): Promise<{ ok: true; cardAddress: string } | { ok: false; error: string }> {
	try {
		const res = await fetch(`${BEAMIO_API}/api/setActivePosAddress`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ wallet, cardAddress }),
		})
		const json = (await res.json().catch(() => ({}))) as {
			ok?: boolean
			cardAddress?: string
			myPosAddress?: string
			error?: string
		}
		if (!res.ok || json.ok === false) {
			return { ok: false, error: String(json.error ?? `HTTP ${res.status}`) }
		}
		const card = json.cardAddress ?? json.myPosAddress ?? cardAddress
		return { ok: true, cardAddress: card }
	} catch (e) {
		return { ok: false, error: e instanceof Error ? e.message : 'Network error' }
	}
}

export async function fetchPosLedger(eoa: string, infraCard: string): Promise<PosLedgerSnapshot | null> {
	try {
		const params = new URLSearchParams({ eoa, infraCard })
		const res = await posReadFetch(`${BEAMIO_API}/api/posLedger?${params}`)
		if (!res.ok) return null
		const json = await res.json()
		return parsePosLedgerResponse(json)
	} catch {
		return null
	}
}

export async function fetchBUnitBalance(address: string): Promise<number | null> {
	try {
		const params = new URLSearchParams({ address })
		const res = await posReadFetch(`${BEAMIO_API}/api/getBUnitBalance?${params}`)
		if (!res.ok) return null
		const json = (await res.json()) as {
			ok?: boolean
			balance?: number | string
			balance6?: string
			total?: number | string
			free?: number | string
		}
		if (json.total != null) {
			const n = Number(json.total)
			return Number.isFinite(n) ? n : null
		}
		if (json.balance != null) {
			const n = Number(json.balance)
			return Number.isFinite(n) ? n : null
		}
		if (json.balance6 != null) {
			const n = Number(json.balance6) / 1e6
			return Number.isFinite(n) ? n : null
		}
		return null
	} catch {
		return null
	}
}

export async function fetchCardAdminInfo(
	cardAddress: string,
	wallet: string,
): Promise<CardAdminInfoResponse | null> {
	try {
		const params = new URLSearchParams({ cardAddress, wallet })
		const res = await posReadFetch(`${BEAMIO_API}/api/getCardAdminInfo?${params}`)
		if (!res.ok) return null
		return (await res.json()) as CardAdminInfoResponse
	} catch {
		return null
	}
}

export async function fetchWalletAssets(wallet: string, merchantInfraCard?: string): Promise<{
	hasAAAccount?: boolean
	cardName?: string
} | null> {
	try {
		const params = new URLSearchParams({ wallet, cardsScope: 'merchantInfraOnly' })
		if (merchantInfraCard) params.set('merchantInfraCard', merchantInfraCard)
		const res = await posReadFetch(`${BEAMIO_API}/api/getWalletAssets?${params}`)
		if (!res.ok) return null
		const json = (await res.json()) as {
			ok?: boolean
			hasAAAccount?: boolean
			cards?: Array<{ cardName?: string; cardAddress?: string }>
		}
		const card = json.cards?.[0]
		return {
			hasAAAccount: json.hasAAAccount,
			cardName: card?.cardName,
		}
	} catch {
		return null
	}
}

export async function fetchActiveCoupons(
	card: string,
): Promise<MerchantActiveIssuedCoupon[] | null> {
	try {
		const params = new URLSearchParams({ card, limit: '50' })
		const res = await posReadFetch(`${BEAMIO_API}/api/cardActiveIssuedCouponSeries?${params}`)
		if (!res.ok) return null
		const json = (await res.json()) as { items?: unknown[] }
		if (!Array.isArray(json.items)) return []
		return json.items
			.map(parseMerchantActiveIssuedCouponRow)
			.filter(Boolean) as MerchantActiveIssuedCoupon[]
	} catch {
		return null
	}
}

export async function fetchCardMetadataPointSystem(cardAddress: string): Promise<boolean | null> {
	try {
		const root = await fetchCardMetadataRoot(cardAddress)
		if (!root?.metadata || typeof root.metadata !== 'object') return null
		return parsePointSystemEnabledFromMetadata(root.metadata as Record<string, unknown>)
	} catch {
		return null
	}
}

function unwrapCardMetadataRoot(raw: unknown): Record<string, unknown> | undefined {
	if (!raw) return undefined
	if (typeof raw === 'string') {
		try {
			const parsed = JSON.parse(raw) as unknown
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>
			}
		} catch {
			return undefined
		}
		return undefined
	}
	if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>
	return undefined
}

export async function fetchCardMetadataRoot(
	cardAddress: string,
): Promise<{ metadata?: Record<string, unknown> } | null> {
	try {
		const params = new URLSearchParams({ cardAddress })
		const res = await posReadFetch(`${BEAMIO_API}/api/cardMetadata?${params}`)
		if (!res.ok) return null
		const json = (await res.json()) as { metadata?: unknown; metadata_json?: unknown }
		const metadata = unwrapCardMetadataRoot(json.metadata ?? json.metadata_json)
		return metadata ? { metadata } : { metadata: undefined }
	} catch {
		return null
	}
}

/** `/api/cardMetadata` → `baseMembership` + higher `tiers[]` (legacy: fee rows in `tiers` only). */
export async function fetchCardMetadataTiersBundle(
	cardAddress: string | undefined,
): Promise<{ rows: MetadataTierRow[]; fromApi: boolean }> {
	const addr = cardAddress?.trim() ?? ''
	if (!addr) return { rows: [], fromApi: false }
	const resp = await fetchCardMetadataRoot(addr)
	const meta = (resp?.metadata ?? null) as Record<string, unknown> | null
	if (!meta) return { rows: [], fromApi: false }
	const rows = parseCardMetadataMembershipRows(meta)
	return { rows, fromApi: rows.length > 0 }
}

export async function fetchCardCurrencyCode(cardAddress: string): Promise<string | null> {
	try {
		const root = await fetchCardMetadataRoot(cardAddress)
		const meta = root?.metadata
		if (meta && typeof meta === 'object') {
			const ccy = String((meta as { currency?: string }).currency ?? '').trim()
			if (ccy) return ccy.toUpperCase()
		}
		return null
	} catch {
		return null
	}
}

export async function fetchCardOwner(
	cardAddress: string,
	wallet: string,
): Promise<string | null> {
	const info = await fetchCardAdminInfo(cardAddress, wallet)
	return info?.owner?.trim() || null
}

export interface NfcTopupPrepareResult {
	cardAddr?: string
	data?: string
	deadline?: number
	nonce?: string
	wallet?: string
	factoryGateway?: string
	error?: string
}

export async function nfcTopupPrepare(body: {
	uid?: string
	wallet?: string
	beamioTag?: string
	amount: string
	currency: string
	cardAddress: string
	sun?: { e: string; c: string; m: string }
	membershipTierIndex?: number
	membershipFeeFiat6?: string
	/** Principal fiat only (keypad amount); amount may include Top-up Promotion bonus. */
	paidAmount?: string
}): Promise<NfcTopupPrepareResult | null> {
	try {
		const payload: Record<string, string | number> = {
			amount: body.amount,
			currency: body.currency,
			cardAddress: body.cardAddress,
			workflow: 'adminTopup',
			topupMode: 'admin',
		}
		if (body.uid) payload.uid = body.uid
		if (body.wallet) payload.wallet = body.wallet
		if (body.beamioTag) payload.beamioTag = body.beamioTag
		if (body.sun) {
			payload.e = body.sun.e
			payload.c = body.sun.c
			payload.m = body.sun.m
		}
		if (body.membershipTierIndex != null && Number.isFinite(body.membershipTierIndex)) {
			payload.membershipTierIndex = Math.trunc(body.membershipTierIndex)
		}
		if (body.membershipFeeFiat6?.trim()) {
			payload.membershipFeeFiat6 = body.membershipFeeFiat6.trim()
		}
		if (body.paidAmount?.trim()) {
			payload.paidAmount = body.paidAmount.trim()
		}
		const res = await fetch(`${BEAMIO_API}/api/nfcTopupPrepare`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload),
		})
		const json = (await res.json()) as Record<string, unknown>
		if (!res.ok) {
			return { error: String(json.error ?? `HTTP ${res.status}`) }
		}
		if (json.error) {
			return { error: String(json.error) }
		}
		const deadlineRaw = json.deadline
		const deadline =
			typeof deadlineRaw === 'number'
				? deadlineRaw
				: Number(String(deadlineRaw ?? '')) || undefined
		return {
			cardAddr: String(json.cardAddr ?? '').trim() || undefined,
			data: String(json.data ?? '').trim() || undefined,
			deadline: deadline && deadline > 0 ? deadline : undefined,
			nonce: String(json.nonce ?? '').trim() || undefined,
			wallet: String(json.wallet ?? '').trim() || undefined,
			factoryGateway: String(json.factoryGateway ?? '').trim() || undefined,
			error: undefined,
		}
	} catch (e) {
		return { error: e instanceof Error ? e.message : 'Network error' }
	}
}

export interface NfcTopupSubmitResult {
	success: boolean
	txHash?: string
	error?: string
	errorCode?: string
	signer?: string
	expectedSigner?: string
	expectedChainId?: number
}

/** User-facing English for Cluster `/api/nfcTopup` admin / EIP-712 failures (avoid bare "not admin"). */
export function formatNfcTopupAdminError(pay: NfcTopupSubmitResult): string {
	const code = (pay.errorCode ?? '').trim()
	const apiMsg = pay.error?.trim()
	if (code === 'EIP712_CHAIN_ID_MISMATCH') {
		return (
			apiMsg ||
			`Top-up signature used the wrong chainId (Base 8453). Merchant cards require CoNET chainId ${pay.expectedChainId ?? 224422}. Update the POS app and retry.`
		)
	}
	if (code === 'EIP712_SIGNATURE_RECOVERY_MISMATCH') {
		const expected = pay.expectedSigner ? shortAddr(pay.expectedSigner) : 'this terminal'
		const recovered = pay.signer ? shortAddr(pay.signer) : 'a different address'
		return (
			apiMsg ||
			`Top-up signature does not match the terminal wallet (expected ${expected}, recovered ${recovered}). Usually wrong EIP-712 domain (chainId or factory).`
		)
	}
	if (code === 'SIGNER_NOT_CARD_ADMIN' || /not card admin/i.test(apiMsg ?? '')) {
		const who = pay.signer ? shortAddr(pay.signer) : 'This terminal'
		return (
			apiMsg ||
			`${who} is not an admin on this merchant card. Open Workspaces, request Staff approval, then retry.`
		)
	}
	if (
		/stageMembershipFeePurchase/i.test(apiMsg ?? '') ||
		/UserOperation execution failed/i.test(apiMsg ?? '') ||
		/MembershipFeeMismatch/i.test(apiMsg ?? '')
	) {
		if (/MembershipFeeMismatch|feeE6|membership fee/i.test(apiMsg ?? '')) {
			return 'Membership fee could not be confirmed on-chain. Ask the merchant to republish card membership settings, then retry.'
		}
		return apiMsg?.replace(/^Error:\s*/i, '') || 'Membership purchase failed on-chain. Retry in a moment or contact support.'
	}
	return apiMsg || 'Top-up failed'
}

function shortAddr(addr: string): string {
	const a = addr.trim()
	if (a.length < 12) return a
	return `${a.slice(0, 6)}…${a.slice(-4)}`
}

export async function nfcTopupSubmit(body: {
	uid?: string
	wallet?: string
	cardAddr: string
	data: string
	deadline: number
	nonce: string
	adminSignature: string
	/** Terminal EOA that signed — Cluster uses this to distinguish EIP-712 domain bugs from true non-admin. */
	signerEOA?: string
	sun?: { e: string; c: string; m: string }
	currencySplit?: {
		currencyAmount: string
		cardCurrencyAmount: string
		cashCurrencyAmount: string
		bonusCurrencyAmount: string
	}
	usdcTopupSessionId?: string
	membershipTierIndex?: number
	membershipFeeFiat6?: string
	/** Charge: burn customer AA #0 (not merchant transfer). */
	chargeBurnProgramPoints?: boolean
	purpose?: string
	chargeBurnCustomerEOA?: string
	chargeBurnAmountFiat6?: string
	chargeBurnCurrency?: string
	/** Hybrid Charge: USDC Container already paid the 5 B-Unit fee. */
	chargeBurnSkipBunitFee?: boolean
}): Promise<NfcTopupSubmitResult | null> {
	try {
		const payload: Record<string, string | number | boolean> = {
			cardAddr: body.cardAddr,
			data: body.data,
			deadline: body.deadline,
			nonce: body.nonce,
			adminSignature: body.adminSignature,
			workflow: 'adminTopup',
			topupMode: 'admin',
		}
		if (body.uid) payload.uid = body.uid
		if (body.wallet) payload.wallet = body.wallet
		if (body.signerEOA?.trim()) payload.signerEOA = body.signerEOA.trim()
		if (body.sun) {
			payload.e = body.sun.e
			payload.c = body.sun.c
			payload.m = body.sun.m
		}
		if (body.currencySplit) {
			payload.currencyAmount = body.currencySplit.currencyAmount
			payload.cardCurrencyAmount = body.currencySplit.cardCurrencyAmount
			payload.cashCurrencyAmount = body.currencySplit.cashCurrencyAmount
			payload.bonusCurrencyAmount = body.currencySplit.bonusCurrencyAmount
		}
		if (body.usdcTopupSessionId) {
			payload.usdcTopupSessionId = body.usdcTopupSessionId.toLowerCase()
		}
		if (body.membershipTierIndex != null && Number.isFinite(body.membershipTierIndex)) {
			payload.membershipTierIndex = Math.trunc(body.membershipTierIndex)
		}
		if (body.membershipFeeFiat6?.trim()) {
			payload.membershipFeeFiat6 = body.membershipFeeFiat6.trim()
		}
		if (body.chargeBurnProgramPoints) {
			payload.chargeBurnProgramPoints = true
			payload.purpose = body.purpose?.trim() || 'chargeCustomerProgramPoints'
		} else if (body.purpose?.trim()) {
			payload.purpose = body.purpose.trim()
		}
		if (body.chargeBurnCustomerEOA?.trim()) {
			payload.chargeBurnCustomerEOA = body.chargeBurnCustomerEOA.trim()
		}
		if (body.chargeBurnAmountFiat6?.trim()) {
			payload.chargeBurnAmountFiat6 = body.chargeBurnAmountFiat6.trim()
		}
		if (body.chargeBurnCurrency?.trim()) {
			payload.chargeBurnCurrency = body.chargeBurnCurrency.trim()
		}
		if (body.chargeBurnSkipBunitFee) {
			payload.chargeBurnSkipBunitFee = true
		}
		const res = await fetch(`${BEAMIO_API}/api/nfcTopup`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload),
		})
		const json = (await res.json()) as {
			success?: boolean
			txHash?: string
			error?: string
			errorCode?: string
			signer?: string
			expectedSigner?: string
			expectedChainId?: number
		}
		const ok = res.ok && (json.success ?? true)
		return {
			success: ok,
			txHash: json.txHash?.trim() || undefined,
			error: json.error?.trim() || (!ok ? `HTTP ${res.status}` : undefined),
			errorCode: json.errorCode?.trim() || undefined,
			signer: json.signer?.trim() || undefined,
			expectedSigner: json.expectedSigner?.trim() || undefined,
			expectedChainId:
				typeof json.expectedChainId === 'number' ? json.expectedChainId : undefined,
		}
	} catch {
		return null
	}
}

export type UsdcChargeSessionState =
	| 'awaiting_payment'
	| 'verifying'
	| 'settling'
	| 'awaiting_topup_auth'
	| 'awaiting_beneficiary'
	| 'topup_pending'
	| 'topup_confirmed'
	| 'charge_pending'
	| 'success'
	| 'error'
	| 'unknown'

export interface UsdcChargeSessionResult {
	ok: boolean
	sid: string
	state: UsdcChargeSessionState
	error?: string
	topupTxHash?: string
	chargeTxHash?: string
	total?: string
	pendingTopupCardAddr?: string
	pendingTopupData?: string
	pendingTopupDeadline?: number
	pendingTopupNonce?: string
	pendingTopupVerifyingContract?: string
}

export interface OracleRatesResponse {
	usdcad: number
	usdeur: number
	usdjpy: number
	usdcny: number
	usdhkd: number
	usdsgd: number
	usdtwd: number
}

export async function fetchOracle(): Promise<OracleRatesResponse | null> {
	try {
		const res = await fetch(`${BEAMIO_API}/api/getOracle`)
		if (!res.ok) return null
		const json = (await res.json()) as Record<string, unknown>
		const rate = (k: string, d: number) => {
			const v = json[k]
			if (typeof v === 'string') return Number(v) || d
			if (typeof v === 'number') return v
			return d
		}
		return {
			usdcad: rate('usdcad', 1.35),
			usdeur: rate('usdeur', 0.92),
			usdjpy: rate('usdjpy', 150),
			usdcny: rate('usdcny', 7.2),
			usdhkd: rate('usdhkd', 7.8),
			usdsgd: rate('usdsgd', 1.35),
			usdtwd: rate('usdtwd', 31),
		}
	} catch {
		return null
	}
}

export interface PayByNfcUidPrepareResult {
	ok: boolean
	account?: string
	nonce?: string
	deadline?: string
	payeeAA?: string
	unitPriceUSDC6?: string
	cardCurrency?: string
	pointsUnitPriceInCurrencyE6?: string
	error?: string
}

export async function payByNfcUidPrepare(body: {
	uid: string
	payee: string
	amountFiat6: string
	currency: string
	/** Merchant program card — required so prepare quotes that card’s on-chain currency. */
	merchantInfraCard: string
	sun?: { e: string; c: string; m: string }
}): Promise<PayByNfcUidPrepareResult | null> {
	try {
		const payload: Record<string, string> = {
			uid: body.uid,
			payee: body.payee,
			amountFiat6: body.amountFiat6,
			currency: body.currency.toUpperCase(),
			merchantInfraCard: body.merchantInfraCard.trim(),
		}
		if (body.sun) {
			payload.e = body.sun.e
			payload.c = body.sun.c
			payload.m = body.sun.m
		}
		const res = await fetch(`${BEAMIO_API}/api/payByNfcUidPrepare`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload),
		})
		const json = (await res.json()) as Record<string, unknown>
		const ok = Boolean(json.ok ?? res.ok)
		return {
			ok,
			account: json.account ? String(json.account) : undefined,
			nonce: json.nonce ? String(json.nonce) : undefined,
			deadline: json.deadline ? String(json.deadline) : undefined,
			payeeAA: json.payeeAA ? String(json.payeeAA) : undefined,
			unitPriceUSDC6: json.unitPriceUSDC6 ? String(json.unitPriceUSDC6) : undefined,
			cardCurrency: json.cardCurrency ? String(json.cardCurrency) : undefined,
			pointsUnitPriceInCurrencyE6: json.pointsUnitPriceInCurrencyE6
				? String(json.pointsUnitPriceInCurrencyE6)
				: undefined,
			error: json.error ? String(json.error) : undefined,
		}
	} catch {
		return null
	}
}

export interface PayByNfcUidSignResult {
	success: boolean
	txHash?: string
	error?: string
}

export async function payByNfcUidSignContainer(body: {
	uid: string
	containerPayload: Record<string, unknown>
	amountFiat6: string
	currency: string
	merchantInfraCard: string
	sun?: { e: string; c: string; m: string }
	nfcBill: Record<string, string | number>
}): Promise<PayByNfcUidSignResult | null> {
	try {
		const payload: Record<string, unknown> = {
			uid: body.uid,
			containerPayload: body.containerPayload,
			amountFiat6: body.amountFiat6,
			currency: body.currency.toUpperCase(),
			merchantInfraCard: body.merchantInfraCard.trim(),
			...body.nfcBill,
		}
		if (body.sun) {
			payload.e = body.sun.e
			payload.c = body.sun.c
			payload.m = body.sun.m
		}
		const res = await fetch(`${BEAMIO_API}/api/payByNfcUidSignContainer`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload),
		})
		const json = (await res.json()) as Record<string, unknown>
		const ok = res.ok && (json.success !== false)
		return {
			success: ok,
			txHash: (json.USDC_tx as string | undefined)?.trim() || undefined,
			error: json.error ? String(json.error) : !ok ? `HTTP ${res.status}` : undefined,
		}
	} catch {
		return null
	}
}

export interface PostAAtoEOAResult {
	success: boolean
	txHash?: string
	error?: string
}

/** iOS `postAAtoEOA` — Scan to Pay dynamic QR charge relay. */
export async function postAAtoEOA(body: {
	openContainerPayload: Record<string, unknown>
	currency: string
	currencyAmount: string
	merchantInfraCard: string
	chargeBill: Record<string, string | number>
}): Promise<PostAAtoEOAResult | null> {
	try {
		const payload: Record<string, unknown> = {
			openContainerPayload: body.openContainerPayload,
			currency: body.currency.toUpperCase(),
			currencyAmount: body.currencyAmount,
			merchantCardAddress: body.merchantInfraCard.trim(),
			...body.chargeBill,
		}
		const res = await fetch(`${BEAMIO_API}/api/AAtoEOA`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload),
		})
		const json = (await res.json()) as Record<string, unknown>
		const ok = res.ok && json.success !== false
		return {
			success: ok,
			txHash: (json.USDC_tx as string | undefined)?.trim() || undefined,
			error: json.error ? String(json.error) : !ok ? `HTTP ${res.status}` : undefined,
		}
	} catch {
		return null
	}
}

export interface UsdcChargePreCheckResult {
	ok: boolean
	error?: string
	cardCurrency?: string
	total?: string
}

export async function fetchUsdcChargePreCheck(params: {
	cardAddress: string
	pos?: string
	subtotal: string
	tipBps: number
	taxBps: number
	discountBps: number
	currency?: string
}): Promise<UsdcChargePreCheckResult | null> {
	const card = params.cardAddress.trim()
	const sub = params.subtotal.trim()
	if (!card.startsWith('0x') || card.length !== 42 || !sub) return null
	try {
		const q = new URLSearchParams({
			card,
			subtotal: sub,
			tipBps: String(Math.max(0, params.tipBps)),
			taxBps: String(Math.max(0, params.taxBps)),
			discountBps: String(Math.max(0, params.discountBps)),
		})
		if (params.pos?.trim()) q.set('pos', params.pos.trim())
		if (params.currency?.trim()) q.set('currency', params.currency.trim().toUpperCase())
		const res = await fetch(`${BEAMIO_API}/api/nfcUsdcChargePreCheck?${q}`)
		const json = (await res.json()) as Record<string, unknown>
		if (!res.ok && json.ok !== true && !json.error) return null
		return {
			ok: Boolean(json.ok),
			error: json.error ? String(json.error) : undefined,
			cardCurrency: json.currency ? String(json.currency) : undefined,
			total: json.total ? String(json.total) : undefined,
		}
	} catch {
		return null
	}
}

export async function fetchUsdcChargeSession(sid: string): Promise<UsdcChargeSessionResult | null> {
	const sidTrim = sid.trim().toLowerCase()
	if (!sidTrim || sidTrim.length !== 36) return null
	try {
		const params = new URLSearchParams({ sid: sidTrim })
		const res = await fetch(`${BEAMIO_API}/api/nfcUsdcChargeSession?${params}`)
		const json = (await res.json()) as Record<string, unknown>
		if (!res.ok) {
			return {
				ok: false,
				sid: sidTrim,
				state: 'unknown',
				error: String(json.error ?? `HTTP ${res.status}`),
			}
		}
		const stateRaw = String(json.state ?? 'unknown')
		return {
			ok: Boolean(json.ok ?? true),
			sid: String(json.sid ?? sidTrim),
			state: stateRaw as UsdcChargeSessionState,
			error: json.error ? String(json.error) : undefined,
			topupTxHash: json.topupTxHash ? String(json.topupTxHash) : undefined,
			chargeTxHash: json.chargeTxHash ? String(json.chargeTxHash) : undefined,
			total: json.total ? String(json.total) : undefined,
			pendingTopupCardAddr: json.pendingTopupCardAddr
				? String(json.pendingTopupCardAddr)
				: undefined,
			pendingTopupData: json.pendingTopupData ? String(json.pendingTopupData) : undefined,
			pendingTopupDeadline:
				typeof json.pendingTopupDeadline === 'number'
					? json.pendingTopupDeadline
					: Number(json.pendingTopupDeadline) || undefined,
			pendingTopupNonce: json.pendingTopupNonce ? String(json.pendingTopupNonce) : undefined,
			pendingTopupVerifyingContract: json.pendingTopupVerifyingContract
				? String(json.pendingTopupVerifyingContract)
				: undefined,
		}
	} catch {
		return null
	}
}

export async function submitUsdcChargeTopupAuth(
	sid: string,
	signature: string,
): Promise<{ ok: boolean; errorMessage?: string } | null> {
	const sidTrim = sid.trim().toLowerCase()
	const sigTrim = signature.trim()
	if (!sidTrim || sigTrim.length < 130) return null
	try {
		const res = await fetch(`${BEAMIO_API}/api/nfcUsdcChargeTopupAuth`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ sid: sidTrim, signature: sigTrim }),
		})
		const json = (await res.json()) as { success?: boolean; error?: string }
		if (res.ok && json.success) {
			return { ok: true }
		}
		return { ok: false, errorMessage: json.error ?? `HTTP ${res.status}` }
	} catch {
		return null
	}
}

export function numFromLedger(v: unknown): number | null {
	if (v == null || v === '') return null
	const n = Number(v)
	return Number.isFinite(n) ? n : null
}

export async function fetchUIDAssets(params: {
	uid: string
	merchantInfraCard: string
	sun?: { e: string; c: string; m: string }
	/**
	 * Omit to keep the POS default (`merchantInfraOnly` when `merchantInfraCard` is set).
	 * Points top-up must pass `all` so peer-card Reward PT is visible.
	 */
	cardsScope?: 'all'
}): Promise<UIDAssetsResult | null> {
	const uid = params.uid.trim()
	const merchantInfraCard = params.merchantInfraCard.trim()
	if (!uid || !merchantInfraCard) return null
	try {
		const body: Record<string, string> = { uid, merchantInfraCard }
		if (params.cardsScope === 'all') body.cardsScope = 'all'
		if (params.sun) {
			body.e = params.sun.e
			body.c = params.sun.c
			body.m = params.sun.m
		}
		const res = await fetch(`${BEAMIO_API}/api/getUIDAssets`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		})
		let json: unknown = null
		try {
			json = await res.json()
		} catch {
			return res.ok ? null : { ok: false, error: `HTTP ${res.status}` }
		}
		const parsed = parseUIDAssetsResponse(json)
		if (!res.ok) {
			const serverError =
				json && typeof json === 'object' && typeof (json as { error?: unknown }).error === 'string'
					? String((json as { error: string }).error).trim()
					: ''
			return {
				ok: false,
				error: serverError || parsed.error?.trim() || `HTTP ${res.status}`,
			}
		}
		return parsed
	} catch {
		return null
	}
}

export async function fetchWalletAssetsForRead(params: {
	wallet: string
	merchantInfraCard: string
	/** iOS `getWalletAssets(..., forPostPayment: true)` after QR charge. */
	forPostPayment?: boolean
	/**
	 * Omit to keep the POS default (`merchantInfraOnly` when `merchantInfraCard` is set).
	 * Points top-up must pass `all` so peer-card Reward PT is visible.
	 */
	cardsScope?: 'all'
}): Promise<UIDAssetsResult | null> {
	const wallet = params.wallet.trim()
	const merchantInfraCard = params.merchantInfraCard.trim()
	if (!wallet || !merchantInfraCard) return null
	try {
		const body: Record<string, string> = { wallet, merchantInfraCard }
		if (params.cardsScope === 'all') body.cardsScope = 'all'
		if (params.forPostPayment) body.for = 'postPaymentBalance'
		const res = await fetch(`${BEAMIO_API}/api/getWalletAssets`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		})
		let json: unknown = null
		try {
			json = await res.json()
		} catch {
			return res.ok ? null : { ok: false, error: `HTTP ${res.status}` }
		}
		const parsed = parseUIDAssetsResponse(json)
		if (!res.ok) {
			const serverError =
				json && typeof json === 'object' && typeof (json as { error?: unknown }).error === 'string'
					? String((json as { error: string }).error).trim()
					: ''
			return {
				ok: false,
				error: serverError || parsed.error?.trim() || `HTTP ${res.status}`,
			}
		}
		return parsed
	} catch {
		return null
	}
}

export interface CardCouponPosClaimResult {
	success: boolean
	txHash?: string
	rewardPtAmount?: string
	error?: string
}

export interface CardCouponPosClaimPrepareResult {
	success: boolean
	cardAddress?: string
	couponId?: string
	userEOA?: string
	tokenId?: string
	data?: string
	deadline?: number
	nonce?: string
	factoryGateway?: string
	rewardPtAmount?: string
	rewardPtTokenId?: string
	error?: string
}

export interface CardCouponPosClaimSubmitResult {
	success: boolean
	txHash?: string
	error?: string
}

export interface CardCouponPosConsumePrepareResult {
	success: boolean
	/** `burn` (new card) or `transfer` / openContainerSurrender (legacy card). */
	mode?: 'burn' | 'transfer'
	/** Legacy card without cardSelfBurn — transfer coupon via OpenContainer to POS/admin/owner. */
	useOpenContainerSurrender?: boolean
	requiresCustomerAuth?: boolean
	/** @deprecated use requiresCustomerAuth */
	requiresNfcSurrender?: boolean
	cardAddress?: string
	couponId?: string
	userEOA?: string
	userAccount?: string
	data?: string
	deadline?: number
	nonce?: string
	factoryGateway?: string
	tokenId?: string
	amount?: string
	/** Holder AA (burn target / OpenContainer account). */
	targetAddress?: string
	/** Legacy transfer recipient: POS terminal, admin, or card owner. */
	transferRecipient?: string
	cardOwnerEOA?: string
	message?: string
	error?: string
}

export interface CardCouponPosConsumeNfcSignResult {
	success: boolean
	openContainerPayload?: Record<string, unknown>
	cardAddress?: string
	couponId?: string
	userEOA?: string
	userAccount?: string
	tokenId?: string
	amount?: string
	posOperator?: string
	error?: string
}

export interface CardCouponPosConsumeSubmitResult {
	success: boolean
	txHash?: string
	error?: string
}

export interface BurnChargeRewardPrepareResult {
	success: boolean
	cardAddr?: string
	data?: string
	deadline?: number
	nonce?: string
	factoryGateway?: string
	error?: string
}

/** Burn program points (#0) — Charge customer settlement / admin deduct path. */
export async function burnPointsByAdminPrepare(params: {
	cardAddress: string
	target: string
	amount: string
	purpose?: string
}): Promise<BurnChargeRewardPrepareResult | null> {
	const card = params.cardAddress.trim()
	const target = params.target.trim()
	const amount = params.amount.trim()
	if (!card.startsWith('0x') || !target.startsWith('0x') || !amount) {
		return { success: false, error: 'Invalid burn payload.' }
	}
	try {
		const body: Record<string, string> = { cardAddress: card, target, amount }
		if (params.purpose?.trim()) body.purpose = params.purpose.trim()
		const res = await fetch(`${BEAMIO_API}/api/burnPointsByAdminPrepare`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		})
		const json = (await res.json()) as Record<string, unknown>
		if (!res.ok) {
			return { success: false, error: String(json.error ?? `HTTP ${res.status}`) }
		}
		const data = String(json.data ?? '').trim() || undefined
		const nonce = String(json.nonce ?? '').trim() || undefined
		const deadlineRaw = json.deadline
		const deadline =
			typeof deadlineRaw === 'number'
				? deadlineRaw
				: Number(String(deadlineRaw ?? '')) || undefined
		const cardAddr = String(json.cardAddr ?? card).trim() || card
		const factoryGateway = String(json.factoryGateway ?? '').trim() || undefined
		if (!data || !nonce || !deadline || deadline <= 0) {
			return {
				success: false,
				cardAddr,
				data,
				deadline,
				nonce,
				factoryGateway,
				error: String(json.error ?? 'Prepare failed.'),
			}
		}
		return {
			success: true,
			cardAddr,
			data,
			deadline,
			nonce,
			factoryGateway,
		}
	} catch {
		return null
	}
}

/** Burn Reward PT (#13) — iOS `burnChargeRewardByAdminPrepare`. */
export async function burnChargeRewardByAdminPrepare(params: {
	cardAddress: string
	target: string
	amount: string
}): Promise<BurnChargeRewardPrepareResult | null> {
	const card = params.cardAddress.trim()
	const target = params.target.trim()
	const amount = params.amount.trim()
	if (!card.startsWith('0x') || !target.startsWith('0x') || !amount) {
		return { success: false, error: 'Invalid burn payload.' }
	}
	try {
		const res = await fetch(`${BEAMIO_API}/api/burnChargeRewardByAdminPrepare`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ cardAddress: card, target, amount }),
		})
		const json = (await res.json()) as Record<string, unknown>
		if (!res.ok) {
			return { success: false, error: String(json.error ?? `HTTP ${res.status}`) }
		}
		const data = String(json.data ?? '').trim() || undefined
		const nonce = String(json.nonce ?? '').trim() || undefined
		const deadlineRaw = json.deadline
		const deadline =
			typeof deadlineRaw === 'number'
				? deadlineRaw
				: Number(String(deadlineRaw ?? '')) || undefined
		const cardAddr = String(json.cardAddr ?? card).trim() || card
		const factoryGateway = String(json.factoryGateway ?? '').trim() || undefined
		if (!data || !nonce || !deadline || deadline <= 0) {
			return {
				success: false,
				cardAddr,
				data,
				deadline,
				nonce,
				factoryGateway,
				error: String(json.error ?? 'Prepare failed.'),
			}
		}
		return {
			success: true,
			cardAddr,
			data,
			deadline,
			nonce,
			factoryGateway,
		}
	} catch {
		return null
	}
}

/** POS one-tap open-coupon claim — NFC path only (uid/tagId present). QR/wallet uses prepare+submit. */
export async function cardCouponPosClaim(params: {
	cardAddress: string
	couponId: string
	userEOA: string
	uid?: string
	tagIdHex?: string
	tokenId?: string
	signerEOA?: string
}): Promise<CardCouponPosClaimResult | null> {
	const card = params.cardAddress.trim()
	const couponId = params.couponId.trim()
	const userEOA = params.userEOA.trim()
	if (!isPlausibleEvmAddress(card) || !isPlausibleEvmAddress(userEOA) || !couponId) {
		return { success: false, error: 'Invalid claim payload.' }
	}
	const body: Record<string, string> = {
		cardAddress: card,
		couponId,
		userEOA,
	}
	const uid = params.uid?.trim()
	const tagIdHex = params.tagIdHex?.trim()
	const tokenId = params.tokenId?.trim()
	const signerEOA = params.signerEOA?.trim()
	if (uid) body.uid = uid
	if (tagIdHex) body.tagIdHex = tagIdHex
	if (tokenId) body.tokenId = tokenId
	if (isPlausibleEvmAddress(signerEOA)) body.signerEOA = signerEOA!
	try {
		const res = await fetch(`${BEAMIO_API}/api/cardCouponPosClaim`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		})
		const json = (await res.json()) as { success?: boolean; tx?: string; error?: string; rewardPtAmount?: string }
		const ok = res.ok && (json.success ?? true)
		return {
			success: ok,
			txHash: json.tx?.trim() || undefined,
			rewardPtAmount: json.rewardPtAmount?.trim() || undefined,
			error: json.error?.trim() || (!ok ? `HTTP ${res.status}` : undefined),
		}
	} catch {
		return null
	}
}

/** POS balance open-coupon claim prepare — aligns consume prepare pattern. */
export async function cardCouponPosClaimPrepare(params: {
	cardAddress: string
	couponId: string
	userEOA: string
	signerEOA?: string
	tokenId?: string
}): Promise<CardCouponPosClaimPrepareResult | null> {
	const card = params.cardAddress.trim()
	const couponId = params.couponId.trim()
	const userEOA = params.userEOA.trim()
	if (!isPlausibleEvmAddress(card) || !isPlausibleEvmAddress(userEOA) || !couponId) {
		return { success: false, error: 'Invalid claim payload.' }
	}
	const body: Record<string, string> = {
		cardAddress: card,
		couponId,
		userEOA,
	}
	const tokenId = params.tokenId?.trim()
	const signerEOA = params.signerEOA?.trim()
	if (tokenId) body.tokenId = tokenId
	if (isPlausibleEvmAddress(signerEOA)) body.signerEOA = signerEOA!
	try {
		const res = await fetch(`${BEAMIO_API}/api/cardCouponPosClaimPrepare`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		})
		const json = (await res.json()) as CardCouponPosClaimPrepareResult
		if (!res.ok) {
			return { success: false, error: json.error?.trim() || `HTTP ${res.status}` }
		}
		return json
	} catch {
		return null
	}
}

/** Submit admin-signed ExecuteForAdmin for open-coupon claim. */
export async function cardCouponPosClaimSubmit(params: {
	cardAddress: string
	couponId?: string
	data: string
	deadline: number
	nonce: string
	adminSignature: string
	signerEOA?: string
	rewardPtOpenContainer?: Record<string, unknown>
}): Promise<CardCouponPosClaimSubmitResult | null> {
	const cardAddress = params.cardAddress.trim()
	const data = params.data.trim()
	const nonce = params.nonce.trim()
	const adminSignature = params.adminSignature.trim()
	if (!isPlausibleEvmAddress(cardAddress) || !data || !nonce || !adminSignature) {
		return { success: false, error: 'Invalid claim submit payload.' }
	}
	const body: Record<string, string | number | Record<string, unknown>> = {
		cardAddress,
		data,
		deadline: params.deadline,
		nonce,
		adminSignature,
	}
	const signerEOA = params.signerEOA?.trim()
	const couponId = params.couponId?.trim()
	if (isPlausibleEvmAddress(signerEOA)) body.signerEOA = signerEOA!
	if (couponId) body.couponId = couponId
	if (params.rewardPtOpenContainer) body.rewardPtOpenContainer = params.rewardPtOpenContainer
	try {
		const res = await fetch(`${BEAMIO_API}/api/cardCouponPosClaimSubmit`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		})
		const json = (await res.json()) as CardCouponPosClaimSubmitResult & { tx?: string }
		const ok = res.ok && (json.success ?? true)
		return {
			success: ok,
			txHash: json.txHash?.trim() || json.tx?.trim() || undefined,
			error: json.error?.trim() || (!ok ? `HTTP ${res.status}` : undefined),
		}
	} catch {
		return null
	}
}

/** POS balance coupon consume prepare — aligns iOS `BeamioAPIClient.cardCouponPosConsumePrepare`. */
export async function cardCouponPosConsumePrepare(params: {
	cardAddress: string
	couponId: string
	userEOA: string
	signerEOA?: string
	posOperator?: string
	tokenId?: string
	amount?: string
}): Promise<CardCouponPosConsumePrepareResult | null> {
	const card = params.cardAddress.trim()
	const couponId = params.couponId.trim()
	const userEOA = params.userEOA.trim()
	const amount = (params.amount ?? '1').trim()
	if (!isPlausibleEvmAddress(card) || !isPlausibleEvmAddress(userEOA) || !couponId || !amount) {
		return { success: false, error: 'Invalid consume payload.' }
	}
	const body: Record<string, string> = {
		cardAddress: card,
		couponId,
		userEOA,
		amount,
	}
	const signerEOA = params.signerEOA?.trim()
	const posOperator = params.posOperator?.trim() || signerEOA
	const tokenId = params.tokenId?.trim()
	if (isPlausibleEvmAddress(signerEOA)) body.signerEOA = signerEOA!
	if (isPlausibleEvmAddress(posOperator)) body.posOperator = posOperator!
	if (tokenId) body.tokenId = tokenId
	try {
		const res = await fetch(`${BEAMIO_API}/api/cardCouponPosConsumePrepare`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		})
		const json = (await res.json()) as Record<string, unknown>
		const ok = res.ok && json.success !== false
		const deadlineRaw = json.deadline
		const deadline =
			typeof deadlineRaw === 'number'
				? deadlineRaw
				: Number(String(deadlineRaw ?? '')) || undefined
		const useOpenContainerSurrender = Boolean(json.useOpenContainerSurrender)
		const modeRaw = String(json.mode ?? '').trim().toLowerCase()
		const mode: 'burn' | 'transfer' | undefined =
			modeRaw === 'transfer' || useOpenContainerSurrender
				? 'transfer'
				: modeRaw === 'burn' || Boolean(json.data)
					? 'burn'
					: undefined
		const requiresCustomerAuth =
			Boolean(json.requiresCustomerAuth) || useOpenContainerSurrender
		const message = String(json.message ?? json.error ?? '').trim() || undefined
		return {
			success: ok,
			mode,
			useOpenContainerSurrender,
			requiresCustomerAuth,
			requiresNfcSurrender: Boolean(json.requiresNfcSurrender) || requiresCustomerAuth,
			cardAddress: String(json.cardAddress ?? '').trim() || undefined,
			couponId: String(json.couponId ?? '').trim() || undefined,
			userEOA: String(json.userEOA ?? '').trim() || undefined,
			userAccount: String(json.userAccount ?? '').trim() || undefined,
			data: String(json.data ?? '').trim() || undefined,
			deadline: deadline && deadline > 0 ? deadline : undefined,
			nonce: String(json.nonce ?? '').trim() || undefined,
			factoryGateway: String(json.factoryGateway ?? '').trim() || undefined,
			tokenId: String(json.tokenId ?? '').trim() || undefined,
			amount: String(json.amount ?? '').trim() || undefined,
			targetAddress: String(json.targetAddress ?? '').trim() || undefined,
			transferRecipient: String(json.transferRecipient ?? '').trim() || undefined,
			cardOwnerEOA: String(json.cardOwnerEOA ?? '').trim() || undefined,
			message,
			error: !ok ? message || `HTTP ${res.status}` : undefined,
		}
	} catch {
		return null
	}
}

/** Legacy card: sign OpenContainer coupon transfer with API-hosted NFC key. */
export async function cardCouponPosConsumeNfcSign(params: {
	cardAddress: string
	couponId: string
	userEOA: string
	posOperator: string
	signerEOA?: string
	uid?: string
	tagIdHex?: string
	tokenId?: string
	amount?: string
}): Promise<CardCouponPosConsumeNfcSignResult | null> {
	const card = params.cardAddress.trim()
	const couponId = params.couponId.trim()
	const userEOA = params.userEOA.trim()
	const posOperator = params.posOperator.trim()
	const amount = (params.amount ?? '1').trim()
	if (
		!isPlausibleEvmAddress(card) ||
		!isPlausibleEvmAddress(userEOA) ||
		!isPlausibleEvmAddress(posOperator) ||
		!couponId
	) {
		return { success: false, error: 'Invalid NFC surrender payload.' }
	}
	const body: Record<string, string> = {
		cardAddress: card,
		couponId,
		userEOA,
		posOperator,
		amount,
	}
	const signerEOA = params.signerEOA?.trim()
	const tokenId = params.tokenId?.trim()
	const uid = params.uid?.trim()
	const tagIdHex = params.tagIdHex?.trim()
	if (isPlausibleEvmAddress(signerEOA)) body.signerEOA = signerEOA!
	if (tokenId) body.tokenId = tokenId
	if (uid) body.uid = uid
	if (tagIdHex) body.tagIdHex = tagIdHex
	try {
		const res = await fetch(`${BEAMIO_API}/api/cardCouponPosConsumeNfcSign`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		})
		const json = (await res.json()) as Record<string, unknown>
		const ok = res.ok && json.success !== false
		const payload = json.openContainerPayload
		return {
			success: ok,
			openContainerPayload:
				payload && typeof payload === 'object' && !Array.isArray(payload)
					? (payload as Record<string, unknown>)
					: undefined,
			cardAddress: String(json.cardAddress ?? '').trim() || undefined,
			couponId: String(json.couponId ?? '').trim() || undefined,
			userEOA: String(json.userEOA ?? '').trim() || undefined,
			userAccount: String(json.userAccount ?? '').trim() || undefined,
			tokenId: String(json.tokenId ?? '').trim() || undefined,
			amount: String(json.amount ?? '').trim() || undefined,
			posOperator: String(json.posOperator ?? '').trim() || undefined,
			error: String(json.error ?? '').trim() || (!ok ? `HTTP ${res.status}` : undefined),
		}
	} catch {
		return null
	}
}

/** Relay OpenContainer coupon surrender (legacy transfer) via `/api/AAtoEOA`. */
export async function postAAtoEOACouponSurrender(body: {
	openContainerPayload: Record<string, unknown>
	merchantCardAddress: string
	posOperator: string
	couponBurnUserEOA: string
	couponBurnRefWallet?: string
}): Promise<PostAAtoEOAResult | null> {
	try {
		const payload: Record<string, unknown> = {
			openContainerPayload: body.openContainerPayload,
			merchantCardAddress: body.merchantCardAddress.trim(),
			posOperator: body.posOperator.trim(),
			couponOpenContainerSurrender: true,
			couponBurnUserEOA: body.couponBurnUserEOA.trim(),
			forText: 'POS coupon surrender',
			currency: 'USDC',
			currencyAmount: '0',
		}
		const ref = body.couponBurnRefWallet?.trim()
		if (isPlausibleEvmAddress(ref)) payload.couponBurnRefWallet = ref!
		const res = await fetch(`${BEAMIO_API}/api/AAtoEOA`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload),
		})
		const json = (await res.json()) as Record<string, unknown>
		const ok = res.ok && json.success !== false
		return {
			success: ok,
			txHash:
				(json.USDC_tx as string | undefined)?.trim() ||
				String(json.txHash ?? json.tx ?? '').trim() ||
				undefined,
			error: json.error ? String(json.error) : !ok ? `HTTP ${res.status}` : undefined,
		}
	} catch {
		return null
	}
}

/** Submit admin-signed ExecuteForAdmin for coupon consume — aligns iOS `cardCouponPosConsumeSubmit`. */
export async function cardCouponPosConsumeSubmit(params: {
	cardAddress: string
	data: string
	deadline: number
	nonce: string
	adminSignature: string
	signerEOA?: string
}): Promise<CardCouponPosConsumeSubmitResult | null> {
	const card = params.cardAddress.trim()
	const data = params.data.trim()
	const nonce = params.nonce.trim()
	const adminSignature = params.adminSignature.trim()
	if (!isPlausibleEvmAddress(card) || !data || !nonce || !adminSignature) {
		return { success: false, error: 'Invalid consume submit payload.' }
	}
	const body: Record<string, string | number> = {
		cardAddress: card,
		data,
		deadline: params.deadline,
		nonce,
		adminSignature,
	}
	const signerEOA = params.signerEOA?.trim()
	if (isPlausibleEvmAddress(signerEOA)) body.signerEOA = signerEOA!
	try {
		const res = await fetch(`${BEAMIO_API}/api/cardCouponPosConsumeSubmit`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		})
		const json = (await res.json()) as Record<string, unknown>
		const ok = res.ok && json.success !== false
		const txHash = String(json.txHash ?? json.tx ?? '').trim() || undefined
		return {
			success: ok,
			txHash,
			error: String(json.error ?? '').trim() || (!ok ? `HTTP ${res.status}` : undefined),
		}
	} catch {
		return null
	}
}
