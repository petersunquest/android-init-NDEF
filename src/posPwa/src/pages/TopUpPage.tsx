import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
	fetchCardCurrencyCode,
	fetchMerchantCardStripeStatus,
	fetchCardMetadataRoot,
	fetchCardMetadataTiersBundle,
	fetchCardOwner,
	fetchUIDAssets,
	fetchWalletAssetsForRead,
} from '@/api/beamioApi'
import type { UIDAssetsResult } from '@/types/pos'
import { metadataTiersHaveMembershipFee } from '@/utils/beamioPaymentRouting'
import { displayFiatPrefixFromCode } from '@/utils/display'
import { PosFlowLoadingShell } from '@/components/PosFlowLoadingShell'
import { PosScanExecutingShell } from '@/components/PosScanExecutingShell'
import { PosTopupExecutingCard } from '@/components/PosTopupExecutingCard'
import { TopupAmountPadPage } from '@/components/TopupAmountPadPage'
import { TopupPaymentMethodPage } from '@/components/TopupPaymentMethodPage'
import { TopupSuccessView } from '@/components/TopupSuccessView'
import { TopupUsdcQrPanel } from '@/components/TopupUsdcQrPanel'
import { usePosSession } from '@/providers/PosSessionProvider'
import { usePosMembershipKyc } from '@/hooks/usePosMembershipKyc'
import { buildTopupSuccessPassHero } from '@/utils/posSuccessHero'
import {
	parseRechargeBonusRulesFromMetadata,
	resolveTopupApiAmountAndSplit,
} from '@/utils/programRechargeBonus'
import { cancelPosCustomerScan, runPosCustomerScanFlow } from '@/utils/posScanFlow'
import { POS_HOME_ROUTES } from '@/utils/posHomeActionRoutes'
import {
	readBalanceCustomerHasValidMembership,
} from '@/utils/readBalanceMembership'
import { memberNoFromCard } from '@/utils/readBalanceAssets'
import type { PosHomeLocationState } from '@/utils/posHomeLocationState'
import {
	executeNfcTopup,
	type TopupCustomerTarget,
	type TopupExecuteProgressPhase,
	type TopupExecuteSuccess,
} from '@/utils/topupExecute'
import {
	isExternalWalletStablecoinMethod,
	POS_TERMINAL_TOPUP_POLICY_ALL,
	type TopupPaymentMethodRaw,
} from '@/utils/topupPaymentMethod'
import type { NfcTopupCurrencySplit } from '@/utils/topupCurrencySplit'
import {
	buildUsdcTopupQrUrlPhase1,
	buildUsdcTopupQrUrlWithNfc,
	newTopupUsdcSessionId,
	pollUsdcTopupSession,
	usdcTopupCustomerHint,
} from '@/utils/topupUsdcSession'
import { collectStripePhysicalTopup } from '@/utils/stripePhysicalPayment'

type TopUpPhase =
	| 'amount'
	| 'method'
	| 'scan-customer'
	| 'membership-required'
	| 'stripe-tap-to-pay'
	| 'executing'
	| 'usdc-qr'
	| 'scan-nfc-after-usdc'
	| 'success'

interface TopupDraft {
	method: TopupPaymentMethodRaw
	keypadAmount: string
	currencyAmount: string
	apiAmount: string
	split: NfcTopupCurrencySplit | null
	membershipTierIndex?: number
	membershipFeeFiat6?: string
}

function customerTargetFromScan(
	scan:
		| { status: 'nfc'; detail: { queryUid?: string; tagUidHex?: string; sun?: { e: string; c: string; m: string } } }
		| { status: 'qr'; identity: { beamioTag?: string; wallet?: string } },
): TopupCustomerTarget | null {
	if (scan.status === 'nfc') {
		const uid = (scan.detail.queryUid ?? scan.detail.tagUidHex ?? '').trim()
		if (!uid || !scan.detail.sun) return null
		return { uid, sun: scan.detail.sun }
	}
	if (scan.identity.beamioTag?.trim()) {
		return { beamioTag: scan.identity.beamioTag.trim() }
	}
	if (scan.identity.wallet) {
		return { wallet: scan.identity.wallet }
	}
	return null
}

async function fetchTopupCustomerAssets(
	target: TopupCustomerTarget,
	merchantInfraCard: string,
): Promise<UIDAssetsResult | null> {
	if (target.beamioTag) {
		return fetchUIDAssets({ uid: target.beamioTag, merchantInfraCard })
	}
	if (target.wallet) {
		return fetchWalletAssetsForRead({ wallet: target.wallet, merchantInfraCard })
	}
	if (target.uid && target.sun) {
		return fetchUIDAssets({ uid: target.uid, merchantInfraCard, sun: target.sun })
	}
	return null
}

/**
 * iOS-aligned Top-up: amount pad → NFC/QR → (USDC QR + poll) → sign & execute → success.
 */
export function TopUpPage() {
	const navigate = useNavigate()
	const { merchantInfraCard, walletAddress, refreshHome, pointSystemEnabled } = usePosSession()
	const membershipKyc = usePosMembershipKyc()

	const [phase, setPhase] = useState<TopUpPhase>('method')
	type StripeGateStatus = Awaited<ReturnType<typeof fetchMerchantCardStripeStatus>>
	type StripeGateState = { card: string; status: StripeGateStatus | null; failed: boolean }
	const isStripeTopupReady = (status: StripeGateStatus | null): boolean =>
		status !== null &&
		status.connected === true &&
		status.linked === true &&
		status.chargesEnabled === true &&
		status.detailsSubmitted === true &&
		status.topupEnabled === true
	const currentStripeCard = merchantInfraCard?.trim() ?? ''
	const latestStripeCardRef = useRef(currentStripeCard)
	const selectedStripeCardRef = useRef('')
	const [stripeGate, setStripeGate] = useState<StripeGateState | null>(null)
	const stripeGateForCard = stripeGate && stripeGate.card === currentStripeCard ? stripeGate : null
	const stripeGateReady = isStripeTopupReady(stripeGateForCard?.status ?? null)
	const stripeGateLevel: 'loading' | 'ready' | 'disabled' | 'unknown' = !currentStripeCard
		? 'unknown'
		: !stripeGateForCard
			? 'loading'
			: stripeGateReady
				? 'ready'
				: stripeGateForCard.failed || typeof stripeGateForCard.status?.topupEnabled !== 'boolean'
					? 'unknown'
					: 'disabled'
	const stripeNotice =
		stripeGateLevel === 'loading'
			? 'Checking Stripe top-up status...'
			: stripeGateLevel === 'disabled'
				? 'Stripe physical card top-up is disabled for this merchant card.'
				: stripeGateLevel === 'unknown'
					? 'Stripe top-up status is unavailable. Please try again later.'
					: undefined

	useEffect(() => {
		latestStripeCardRef.current = currentStripeCard
		selectedStripeCardRef.current = ''
		setStripeGate(null)
	}, [currentStripeCard])

	useEffect(() => {
		let cancelled = false
		if (phase === 'method' && currentStripeCard) {
			void fetchMerchantCardStripeStatus(currentStripeCard)
				.then((status) => {
					if (cancelled || latestStripeCardRef.current !== currentStripeCard) return
					setStripeGate({ card: currentStripeCard, status, failed: false })
				})
				.catch(() => {
					if (cancelled || latestStripeCardRef.current !== currentStripeCard) return
					setStripeGate({ card: currentStripeCard, status: null, failed: true })
				})
		}
		return () => {
			cancelled = true
		}
	}, [phase, currentStripeCard])
	const [scanCompleted, setScanCompleted] = useState(false)
	const [draft, setDraft] = useState<TopupDraft | null>(null)
	const [selectedMethod, setSelectedMethod] = useState<TopupPaymentMethodRaw | null>(null)
	const [customer, setCustomer] = useState<TopupCustomerTarget | null>(null)
	const [success, setSuccess] = useState<TopupExecuteSuccess | null>(null)
	const [usdcDeepLink, setUsdcDeepLink] = useState('')
	const [usdcHint, setUsdcHint] = useState('')
	const [usdcProgress, setUsdcProgress] = useState('')
	const [usdcSid, setUsdcSid] = useState('')
	const pollAbortRef = useRef<AbortController | null>(null)
	const scanStartedRef = useRef(false)
	const [topupProgress, setTopupProgress] = useState<TopupExecuteProgressPhase>('preparing')
	const [membershipFeeMode, setMembershipFeeMode] = useState(false)
	const [cardCurrencyPrefix, setCardCurrencyPrefix] = useState('$')
	const [terminalError, setTerminalError] = useState('')
	const humanAmountToFiat6 = useCallback((raw: string): string => {
		const value = raw.trim().replace(/,/g, '')
		if (!/^\d+(?:\.\d{0,6})?$/.test(value)) throw new Error('Enter a valid payment amount.')
		const [whole, fraction = ''] = value.split('.')
		return String(BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0') || '0'))
	}, [])

	useEffect(() => {
		const infra = merchantInfraCard?.trim() ?? ''
		if (!infra) return
		let cancelled = false
		void (async () => {
			const [tiersBundle, currency] = await Promise.all([
				fetchCardMetadataTiersBundle(infra),
				fetchCardCurrencyCode(infra),
			])
			if (cancelled) return
			setMembershipFeeMode(metadataTiersHaveMembershipFee(tiersBundle.rows))
			setCardCurrencyPrefix(displayFiatPrefixFromCode(currency ?? 'CAD', 'CAD'))
		})()
		return () => {
			cancelled = true
		}
	}, [merchantInfraCard])

	const goHome = useCallback(
		(error?: string) => {
			const state: PosHomeLocationState = error ? { homeActionError: error } : {}
			navigate(POS_HOME_ROUTES.home, { replace: true, state })
		},
		[navigate],
	)

	const onAmountContinue = useCallback(
		async (input: {
			method: TopupPaymentMethodRaw
			keypadAmount: string
			currencyAmount: string
		}) => {
			setTerminalError('')
			const infra = merchantInfraCard?.trim() ?? ''
			if (!infra) {
				goHome('Terminal program card is not configured.')
				return
			}
			const metaRoot = await fetchCardMetadataRoot(infra)
			const rules = parseRechargeBonusRulesFromMetadata(metaRoot?.metadata ?? null)
			const resolved = resolveTopupApiAmountAndSplit({
				keypadAmount: input.keypadAmount,
				methodRaw: input.method,
				bonusExpanded: false,
				bonusRatePercent: 20,
				programRules: rules,
			})
			setDraft({
				method: input.method,
				keypadAmount: input.keypadAmount,
				currencyAmount: input.currencyAmount,
				apiAmount: resolved.apiAmount,
				split: resolved.split,
			})
			scanStartedRef.current = false
			setScanCompleted(false)
			setPhase('scan-customer')
		},
		[merchantInfraCard, goHome],
	)

	const runCardTopup = useCallback(
		async (target: TopupCustomerTarget, sid?: string) => {
			if (!draft || !walletAddress) {
				goHome('Wallet not initialized')
				return
			}
			const card = merchantInfraCard?.trim() ?? ''
			const linked = await membershipKyc.ensure(card, target.wallet)
			if (!linked) {
				goHome('Add membership details before this membership can be issued.')
				return
			}
			setTopupProgress('preparing')
			setPhase('executing')
			const outcome = await executeNfcTopup({
				target,
				apiAmount: draft.apiAmount,
				currencySplit: draft.split,
				merchantInfraCard: merchantInfraCard?.trim() ?? '',
				posWallet: walletAddress,
				usdcTopupSessionId: sid,
				pointSystemEnabled,
				membershipTierIndex: draft.membershipTierIndex,
				membershipFeeFiat6: draft.membershipFeeFiat6,
				/** Keypad principal only — apiAmount may include Top-up Promotion bonus. */
				paidAmount: draft.keypadAmount,
				onProgress: setTopupProgress,
			})
			if (outcome.status === 'success') {
				setSuccess(outcome.result)
				setPhase('success')
				void refreshHome()
				return
			}
			goHome(outcome.message)
		},
		[draft, walletAddress, merchantInfraCard, goHome, refreshHome, pointSystemEnabled, membershipKyc],
	)

	const startUsdcQrFlow = useCallback(
		async (target: TopupCustomerTarget, fromQrCustomer: boolean) => {
			if (!draft || !walletAddress) {
				goHome('Wallet not initialized')
				return
			}
			const infra = merchantInfraCard?.trim() ?? ''
			const owner = await fetchCardOwner(infra, walletAddress)
			if (!owner) {
				goHome('Cannot resolve card owner. Please retry.')
				return
			}
			const currency = (await fetchCardCurrencyCode(infra)) ?? 'CAD'
			const sid = newTopupUsdcSessionId()
			setUsdcSid(sid)
			let link = ''
			if (target.uid && target.sun) {
				link = buildUsdcTopupQrUrlWithNfc({
					cardAddress: infra,
					cardOwner: owner,
					uid: target.uid,
					sun: target.sun,
					amount: draft.apiAmount,
					currency,
					sid,
					pos: walletAddress,
					paymentMethodRaw: draft.method,
				})
			} else {
				link = buildUsdcTopupQrUrlPhase1({
					cardAddress: infra,
					cardOwner: owner,
					amount: draft.apiAmount,
					currency,
					sid,
					pos: walletAddress,
					paymentMethodRaw: draft.method,
				})
			}
			setUsdcDeepLink(link)
			setUsdcHint(
				usdcTopupCustomerHint(
					draft.method,
					fromQrCustomer || Boolean(target.beamioTag || target.wallet),
				),
			)
			setUsdcProgress('')
			setCustomer(target)
			setScanCompleted(false)
			setPhase('usdc-qr')
		},
		[draft, walletAddress, merchantInfraCard, goHome],
	)

	useEffect(() => {
		if (phase !== 'scan-customer' && phase !== 'scan-nfc-after-usdc') return
		if (scanStartedRef.current) return
		scanStartedRef.current = true

		let cancelled = false
		void (async () => {
			const scan = await runPosCustomerScanFlow()
			if (cancelled) return

			if (scan.status === 'aborted') {
				goHome()
				return
			}
			if (scan.status === 'error') {
				goHome(scan.message)
				return
			}

			const target = customerTargetFromScan(scan)
			if (!target) {
				goHome(
					scan.status === 'nfc'
						? 'Card does not support SUN. Cannot top up.'
						: 'Cannot parse customer identity.',
				)
				return
			}
			// The native scan has already completed. Keep the scan screen
			// visible while the following balance/KYC/top-up work runs, but
			// do not tell the operator that the app is still waiting to scan.
			setScanCompleted(true)
			setCustomer(target)

			if (membershipFeeMode) {
				const assets = await fetchTopupCustomerAssets(target, merchantInfraCard?.trim() ?? '')
				if (cancelled) return
				if (!assets) {
					goHome('Balance query failed. Check network and try again.')
					return
				}
				if (!assets.ok) {
					goHome(assets.error || 'Balance query failed. Please retry.')
					return
				}
				if (!readBalanceCustomerHasValidMembership(assets, merchantInfraCard?.trim() ?? '')) {
					setPhase('membership-required')
					return
				}
			}

			if (draft?.method === 'stripePhysicalCard') {
				const physicalAssets = await fetchTopupCustomerAssets(
					target,
					merchantInfraCard?.trim() ?? '',
				)
				const buyerEoa = target.wallet ?? physicalAssets?.address
				if (!buyerEoa) {
					goHome('A customer wallet is required for physical card top-up.')
					return
				}
				setTopupProgress('preparing')
				const selectedStripeCard = selectedStripeCardRef.current
				if (cancelled) return
				if (!selectedStripeCard || latestStripeCardRef.current !== selectedStripeCard) {
					goHome('Merchant card changed. Please start the top-up again.')
					return
				}
				try {
					const currency = (await fetchCardCurrencyCode(merchantInfraCard?.trim() ?? '')) ?? 'CAD'
						const queriedCard = merchantInfraCard?.trim() ?? ''
						const cardStatus = await fetchMerchantCardStripeStatus(queriedCard)
						if (cancelled) return
						if (
							!queriedCard ||
							latestStripeCardRef.current !== queriedCard ||
							selectedStripeCardRef.current !== queriedCard
						) {
							throw new Error('Merchant card changed. Please start the top-up again.')
						}
						if (!isStripeTopupReady(cardStatus)) {
							throw new Error(
								cardStatus.topupEnabled === false
									? 'Stripe physical card top-up is disabled for this merchant card.'
									: 'Stripe top-up status is unavailable for this merchant card.',
							)
						}
						setPhase('stripe-tap-to-pay')
					const result = await collectStripePhysicalTopup({
						cardAddress: merchantInfraCard?.trim() ?? '',
						buyerEoa,
						amountFiat6: humanAmountToFiat6(draft.keypadAmount),
						currency,
						onProgress: () => setTopupProgress('refreshing'),
					})
					const infraCard = merchantInfraCard?.trim() ?? ''
					const preCard = physicalAssets?.cards?.find(
						(card) => card.cardAddress.trim().toLowerCase() === infraCard.toLowerCase(),
					)
					const preBalance = preCard?.points ?? physicalAssets?.points ?? '0'
					const postAssets = await fetchTopupCustomerAssets(target, infraCard)
					const postCard = postAssets?.cards?.find(
						(card) => card.cardAddress.trim().toLowerCase() === infraCard.toLowerCase(),
					)
					const postBalance = postAssets?.ok
						? postCard?.points ?? postAssets.points ?? preBalance
						: preBalance
					const cardCurrency =
						postCard?.cardCurrency ??
						preCard?.cardCurrency ??
						currency
					setSuccess({
						amount: draft.currencyAmount,
						txHash: result.txHash,
						preBalance,
						postBalance,
						cardCurrency,
						memberNo: memberNoFromCard(postCard ?? preCard),
						customerBeamioTag: postAssets?.beamioTag ?? physicalAssets?.beamioTag,
						address: postAssets?.address ?? physicalAssets?.address ?? buyerEoa,
						passHero: postAssets?.ok
							? buildTopupSuccessPassHero({
									assets: postAssets,
									cardAddr: infraCard,
									merchantInfraCard: infraCard,
									pointSystemEnabled,
									postBalance,
									cardCurrency,
									customerBeamioTag:
										postAssets.beamioTag ?? physicalAssets?.beamioTag,
									customerAddress: postAssets.address ?? buyerEoa,
								})
							: undefined,
					})
					setPhase('success')
					void refreshHome()
				} catch (error) {
					const message =
						error instanceof Error ? error.message : 'Physical card top-up failed.'
					if (/cancel/i.test(message)) {
						goHome()
						return
					}
					setTerminalError(message)
					setPhase('amount')
				}
				return
			}

			if (phase === 'scan-nfc-after-usdc') {
				await runCardTopup(target, usdcSid)
				return
			}

			if (draft && isExternalWalletStablecoinMethod(draft.method)) {
				await startUsdcQrFlow(target, scan.status === 'qr')
				return
			}

			await runCardTopup(target)
		})()

		return () => {
			cancelled = true
			cancelPosCustomerScan()
			// Allow a fresh scan if this phase is mounted again after a
			// cancellation or navigation.
			scanStartedRef.current = false
		}
		// Keep the scan wait stable. Callback identities used after the scan
		// may change during a render; including them here would run cleanup,
		// cancel the native scanner, and leave Top-up permanently loading.
	}, [phase])

	useEffect(() => {
		if (phase !== 'usdc-qr' || !usdcSid) return
		pollAbortRef.current?.abort()
		const ac = new AbortController()
		pollAbortRef.current = ac

		void (async () => {
			const outcome = await pollUsdcTopupSession({
				sid: usdcSid,
				signal: ac.signal,
				onProgress: setUsdcProgress,
			})
			if (ac.signal.aborted) return

			if (outcome.status === 'success') {
				setSuccess({
					amount: draft?.apiAmount ?? '',
					txHash: outcome.txHash,
					preBalance: '—',
					postBalance: '—',
					cardCurrency: 'CAD',
					settlementViaQr: true,
				})
				setPhase('success')
				void refreshHome()
				return
			}
			if (outcome.status === 'timeout') {
				goHome('USDC top-up timed out.')
				return
			}
			if (outcome.status === 'error') {
				goHome(outcome.message)
				return
			}
			if (outcome.status === 'awaiting_beneficiary') {
				if (customer?.beamioTag || customer?.wallet) {
					await runCardTopup(customer, usdcSid)
					return
				}
				scanStartedRef.current = false
				setScanCompleted(false)
				setPhase('scan-nfc-after-usdc')
			}
		})()

		return () => {
			ac.abort()
		}
	}, [phase, usdcSid, customer, draft, goHome, runCardTopup, refreshHome])

	useEffect(() => {
		return () => {
			pollAbortRef.current?.abort()
			cancelPosCustomerScan()
		}
	}, [])

	if (phase === 'amount') {
		return (
			<>
			<TopupAmountPadPage
				membershipRequired={false}
				cardCurrencyPrefix={cardCurrencyPrefix}
				error={terminalError}
				initialAmount={draft?.keypadAmount ?? '0'}
				initialMethod={selectedMethod ?? draft?.method}
				showPaymentMethodSelector={false}
				onCancel={() => goHome()}
				onContinue={(input) => void onAmountContinue(input)}
			/>
			{membershipKyc.node}
			</>
		)
	}

	if (phase === 'method') {
		return (
			<>
			<TopupPaymentMethodPage
				policy={{
					...POS_TERMINAL_TOPUP_POLICY_ALL,
					allowTopupStripePhysicalCard: stripeGateReady,
				}}
				stripeNotice={stripeNotice}
				onCancel={() => goHome()}
				onSelect={(method) => {
					if (method === 'stripePhysicalCard') {
						if (!isStripeTopupReady(stripeGateForCard?.status ?? null)) return
						selectedStripeCardRef.current = currentStripeCard
					}
					setSelectedMethod(method)
					setPhase('amount')
				}}
			/>
			{membershipKyc.node}
			</>
		)
	}

	if (phase === 'membership-required') {
		return (
			<TopupAmountPadPage
				membershipRequired
				cardCurrencyPrefix={cardCurrencyPrefix}
				onCancel={() => goHome()}
				onContinue={() => {
					/* Membership-required state is intentionally not actionable. */
				}}
			/>
		)
	}

	if (phase === 'success' && success) {
		return (
			<TopupSuccessView
				result={success}
				onDone={() => navigate(POS_HOME_ROUTES.home, { replace: true })}
			/>
		)
	}

	if (phase === 'usdc-qr' && usdcDeepLink) {
		return (
			<>
			<TopupUsdcQrPanel
				deepLink={usdcDeepLink}
				hint={usdcHint}
				progressLabel={usdcProgress}
				onCancel={() => goHome()}
			/>
			{membershipKyc.node}
			</>
		)
	}

	if (phase === 'stripe-tap-to-pay') {
		return (
			<PosFlowLoadingShell
				title="Top-up"
				subtitle="Follow the card reader prompts to continue."
				bg="bg-[#f2f2f7]"
			/>
		)
	}

	if (phase === 'executing' && draft) {
		const totalCredit = Number(draft.split?.currencyAmount ?? draft.apiAmount) || 0
		const bonusCredit = Number(draft.split?.bonusCurrencyAmount ?? 0) || 0
		const keypadAmount = Number(draft.currencyAmount ?? draft.keypadAmount) || 0
		return (
			<PosScanExecutingShell
				title="Top-up"
				center={
					<PosTopupExecutingCard
						signingInProgress={topupProgress === 'signing'}
						totalCredit={totalCredit > 0 ? totalCredit : undefined}
						bonusCredit={bonusCredit > 1e-6 ? bonusCredit : undefined}
					/>
				}
				bottomAmount={keypadAmount > 0 ? keypadAmount : totalCredit}
				bottomBonus={bonusCredit > 1e-6 ? bonusCredit : undefined}
				bottomTone="topup"
			/>
		)
	}

	if (phase === 'scan-customer' || phase === 'scan-nfc-after-usdc') {
		return (
			<>
			<PosFlowLoadingShell
				title="Top-up"
				subtitle={
					scanCompleted
						? 'Scan complete. Processing top-up…'
						: phase === 'scan-nfc-after-usdc'
							? 'USDC paid. Scan the customer NFC card…'
							: 'Scan the customer NFC card or QR code to continue…'
				}
				bg="bg-[#f2f2f7]"
			/>
			{membershipKyc.node}
			</>
		)
	}

	return (
		<>
		<PosFlowLoadingShell title="Top-up" subtitle="Loading…" bg="bg-[#f2f2f7]" />
		{membershipKyc.node}
		</>
	)
}
