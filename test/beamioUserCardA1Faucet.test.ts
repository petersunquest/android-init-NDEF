import { expect } from "chai";
import { network } from "hardhat";

const { ethers } = await network.connect();
const METADATA_URI = "https://beamio.ca/api/metadata/0x";
const PRICE_E6 = 1_000_000n;
const TIER_CONFIG = ethers.AbiCoder.defaultAbiCoder().encode(
  ["tuple(uint8 qualificationMode,tuple(uint256 minUsdc6,uint256 attr,uint256 tierExpirySeconds,bool upgradeByBalance)[] tiers,uint256[] membershipFeeE6,uint8[] membershipDurationKind)"],
  [[0, [[PRICE_E6, 0n, 0n, false]], [], []]],
);

async function deployCardFactory() {
  const formatting = await ethers.deployContract("BeamioUserCardFormattingLib");
  const transfer = await ethers.deployContract("BeamioUserCardTransferLib");
  const views = await ethers.deployContract("BeamioUserCardViewsLib");
  const router = await ethers.deployContract("BeamioUserCardModuleRouterLib");
  const gatewayMintFactory = await ethers.getContractFactory("BeamioUserCardGatewayMintLib", {
    libraries: { BeamioUserCardModuleRouterLib: await router.getAddress() },
  });
  const gatewayMint = await gatewayMintFactory.deploy();
  const adminGateway = await ethers.deployContract("BeamioUserCardAdminGatewayLib");
  const redeemGateway = await ethers.deployContract("BeamioUserCardRedeemGatewayLib");
  const membershipFeeOps = await ethers.deployContract("MembershipFeeOpsLib");
  const tierOpsFactory = await ethers.getContractFactory("BeamioUserCardTierOpsLib", {
    libraries: { MembershipFeeOpsLib: await membershipFeeOps.getAddress() },
  });
  const tierOps = await tierOpsFactory.deploy();
  const referrerRegistry = await ethers.deployContract("ReferrerRegistryLib");
  const referrerFactory = await ethers.getContractFactory("BeamioUserCardReferrerLib", {
    libraries: { ReferrerRegistryLib: await referrerRegistry.getAddress() },
  });
  const referrer = await referrerFactory.deploy();
  const updateFactory = await ethers.getContractFactory("BeamioUserCardUpdateLib", {
    libraries: {
      BeamioUserCardReferrerLib: await referrer.getAddress(),
      BeamioUserCardTransferLib: await transfer.getAddress(),
    },
  });
  const update = await updateFactory.deploy();
  const libraries = {
    BeamioUserCardAdminGatewayLib: await adminGateway.getAddress(),
    BeamioUserCardFormattingLib: await formatting.getAddress(),
    BeamioUserCardGatewayMintLib: await gatewayMint.getAddress(),
    BeamioUserCardModuleRouterLib: await router.getAddress(),
    BeamioUserCardRedeemGatewayLib: await redeemGateway.getAddress(),
    BeamioUserCardTierOpsLib: await tierOps.getAddress(),
    BeamioUserCardTransferLib: await transfer.getAddress(),
    BeamioUserCardUpdateLib: await update.getAddress(),
    BeamioUserCardViewsLib: await views.getAddress(),
  };
  return { factory: await ethers.getContractFactory("BeamioUserCard", { libraries }), libraries };
}

async function impersonate(address: string) {
  await ethers.provider.send("hardhat_impersonateAccount", [address]);
  await ethers.provider.send("hardhat_setBalance", [address, "0x56BC75E2D63100000"]);
  return ethers.getSigner(address);
}

async function deployFixture() {
  const [owner, outsider] = await ethers.getSigners();
  const ownerAddr = await owner.getAddress();
  const faucet = await ethers.deployContract("BeamioUserCardFaucetModuleV1");
  const redeem = await ethers.deployContract("BeamioUserCardRedeemModuleVNext");
  const stats = await ethers.deployContract("BeamioUserCardMembershipStatsModuleV1");
  const governance = await ethers.deployContract("BeamioUserCardGovernanceModuleV1");
  const aaFactoryAddr = ethers.getCreateAddress({ from: ownerAddr, nonce: 1000 });
  // A local-only AA-factory predicate: test recipient accounts are contracts, never EOAs.
  await ethers.provider.send("hardhat_setCode", [aaFactoryAddr, "0x600160005260206000f3"]);
  const factory = await ethers.deployContract("BeamioUserCardFactoryPaymasterV07", [
    ownerAddr,
    await redeem.getAddress(),
    ownerAddr,
    ownerAddr,
    aaFactoryAddr,
    ownerAddr,
  ]);
  const adminStats = await ethers.deployContract("BeamioUserCardAdminStatsQueryModuleV1");
  await (await factory.setAdminStatsQueryModule(await adminStats.getAddress())).wait();
  await (await factory.setFaucetModule(await faucet.getAddress())).wait();
  await (await factory.setMembershipStatsModule(await stats.getAddress())).wait();
  await (await factory.setGovernanceModule(await governance.getAddress())).wait();
  const { factory: cardFactory, libraries } = await deployCardFactory();
  const card = await cardFactory.deploy(METADATA_URI, 0, PRICE_E6, ownerAddr, await factory.getAddress());
  await card.waitForDeployment();
  const gateway = await impersonate(await factory.getAddress());
  const holder = await ethers.deployContract("BeamioAccount", [ownerAddr]);
  const id = await factory.nextNftId();
  await (await factory.issueTokenId(await card.getAddress(), true)).wait();
  const faucetIface = await ethers.getContractAt("BeamioUserCardFaucetModuleV1", await card.getAddress());
  const validUntil = BigInt((await ethers.provider.getBlock("latest"))!.timestamp + 86_400);
  const configure = async (tokenId: bigint, price: bigint) => {
    const calldata = faucetIface.interface.encodeFunctionData("setFaucetConfig", [
      tokenId, validUntil, 100n, 1_000n, 10_000n, true, 0, price,
    ]);
    await (await gateway.sendTransaction({ to: await card.getAddress(), data: calldata })).wait();
  };
  await configure(id, 0n);
  const paidId = await factory.nextNftId();
  await (await factory.issueTokenId(await card.getAddress(), true)).wait();
  await configure(paidId, 1_000_000n);
  return { owner, outsider, factory, card, faucet, redeem, stats, gateway, holder, id, paidId, libraries };
}

describe("BeamioUserCard A1 faucet routing", function () {
  this.timeout(240_000);

  it("preserves free FaucetClaimed fields and moves ERC1155 operator to the card", async function () {
    const { factory, card, faucet, gateway, holder, id } = await deployFixture();
    const cardAddr = await card.getAddress();
    const holderAddr = await holder.getAddress();
    const balanceBefore = await card.balanceOf(holderAddr, id);
    const tx = await gateway.sendTransaction({
      to: cardAddr,
      data: card.interface.encodeFunctionData("faucetByGateway", [holderAddr, id, 7n]),
    });
    const receipt = await tx.wait();
    const claim = receipt!.logs.map((log: any) => {
      try { return faucet.interface.parseLog(log); } catch { return null; }
    }).find((event: any) => event?.name === "FaucetClaimed");
    expect(claim?.args.id).to.equal(id);
    expect(claim?.args.userEOA).to.equal(holderAddr);
    expect(claim?.args.acct).to.equal(holderAddr);
    expect(claim?.args.amount).to.equal(7n);
    expect(claim?.args.claimedAfter).to.equal(7n);
    const transfers = receipt!.logs.map((log: any) => {
      try { return card.interface.parseLog(log); } catch { return null; }
    }).filter((event: any) => event?.name === "TransferSingle" && event.args.id === id);
    const transfer = transfers.find((event: any) => event.args.value === 7n);
    expect(transfer?.args.operator).to.equal(cardAddr);
    expect(transfer?.args.operator).to.not.equal(await factory.getAddress());
    // The first free claim also issues one membership card through MembershipStatsModule.
    expect(transfers.reduce((sum: bigint, event: any) => sum + event.args.value, 0n)).to.equal(8n);
    expect((await card.balanceOf(holderAddr, id)) - balanceBefore).to.equal(8n);
  });

  it("uses the card as operator for gateway redeem mint", async function () {
    const { factory, card, redeem, gateway, holder } = await deployFixture();
    const cardAddr = await card.getAddress();
    const holderAddr = await holder.getAddress();
    const redeemCode = "a1-impl2-operator-control";
    const redeemHash = ethers.keccak256(ethers.toUtf8Bytes(redeemCode));
    const validBefore = BigInt((await ethers.provider.getBlock("latest"))!.timestamp + 86_400);
    const redeemCard = await ethers.getContractAt("BeamioUserCardRedeemModuleVNext", cardAddr);
    const createData = redeemCard.interface.encodeFunctionData(
      "createRedeem(bytes32,uint256,uint256,uint64,uint64,uint256[],uint256[])", [
      redeemHash, 1_000_000n, 0n, 0n, validBefore, [0n], [1_000_000n],
      ],
    );
    await (await gateway.sendTransaction({ to: cardAddr, data: createData })).wait();
    const redeemTx = await gateway.sendTransaction({
      to: cardAddr,
      data: card.interface.encodeFunctionData("redeemByGateway", [redeemCode, holderAddr]),
    });
    const redeemReceipt = await redeemTx.wait();
    const pointsTransfer = redeemReceipt!.logs.map((log: any) => {
      try { return card.interface.parseLog(log); } catch { return null; }
    }).find((event: any) => event?.name === "TransferSingle" && event.args.id === 0n);
    expect(pointsTransfer?.args.operator).to.equal(cardAddr);
    expect(pointsTransfer?.args.operator).to.not.equal(await factory.getAddress());
  });

  it("routes faucet calls through FaucetModule and MembershipStatsModule with gateway sender", async function () {
    const { factory, card, faucet, stats, gateway, holder, id } = await deployFixture();
    const cardAddr = await card.getAddress();
    const holderAddr = await holder.getAddress();
    const tx = await gateway.sendTransaction({
      to: cardAddr,
      data: card.interface.encodeFunctionData("faucetByGateway", [holderAddr, id, 7n]),
    });
    const receipt = await tx.wait();
    expect(ethers.getAddress(receipt!.from)).to.equal(await factory.getAddress());
    const trace: any = await ethers.provider.send("debug_traceTransaction", [tx.hash]);
    const delegateCalls = (trace.structLogs ?? []).filter((entry: any) => entry.op === "DELEGATECALL");
    const targets = new Set(delegateCalls.map((entry: any) => {
      const target = entry.stack?.at(-2);
      return target ? ethers.getAddress(`0x${target.slice(-40)}`) : "MISSING_STACK_TARGET";
    }));
    const faucetAddr = await faucet.getAddress();
    const statsAddr = await stats.getAddress();
    expect(targets.has(faucetAddr)).to.equal(true);
    expect(targets.has(statsAddr)).to.equal(true);
  });

  it("outer gateway guard rejects non-gateway caller before any DELEGATECALL", async function () {
    const { card, outsider, holder, id } = await deployFixture();
    const cardAddr = await card.getAddress();
    const holderAddr = await holder.getAddress();
    const data = card.interface.encodeFunctionData("faucetByGateway", [holderAddr, id, 1n]);
    await expect(card.connect(outsider).faucetByGateway(holderAddr, id, 1n))
      .to.be.revertedWithCustomError(card, "UC_UnauthorizedGateway");
    const trace: any = await ethers.provider.send("debug_traceCall", [
      { from: await outsider.getAddress(), to: cardAddr, data },
      "latest",
    ]);
    const logs = trace.structLogs ?? [];
    const delegateCalls = logs.filter((entry: any) => entry.op === "DELEGATECALL");
    const lastOp = logs.at(-1)?.op ?? "NONE";
    expect(delegateCalls.length).to.equal(0);
    expect(trace.failed === true || lastOp === "REVERT").to.equal(true);
  });

  it("preserves paid-faucet event semantics and module gateway authorization", async function () {
    const { factory, card, faucet, gateway, holder, paidId, outsider } = await deployFixture();
    const holderAddr = await holder.getAddress();
    const cardAddr = await card.getAddress();
    const data = card.interface.encodeFunctionData("mintFaucetByGateway", [holderAddr, paidId, 9n]);
    const tx = await gateway.sendTransaction({ to: cardAddr, data });
    const receipt = await tx.wait();
    const claim = receipt!.logs.map((log: any) => {
      try { return faucet.interface.parseLog(log); } catch { return null; }
    }).find((event: any) => event?.name === "FaucetClaimed");
    expect(claim?.args.id).to.equal(paidId);
    expect(claim?.args.userEOA).to.equal(holderAddr);
    expect(claim?.args.amount).to.equal(9n);
    expect(claim?.args.claimedAfter).to.equal(9n);
    const transfer = receipt!.logs.map((log: any) => {
      try { return card.interface.parseLog(log); } catch { return null; }
    }).find((event: any) => event?.name === "TransferSingle" && event.args.id === paidId);
    expect(transfer?.args.operator).to.equal(cardAddr);
    await expect(card.connect(outsider).faucetByGateway(holderAddr, paidId, 1n)).to.be.revert(ethers);
    await expect(card.connect(outsider).mintFaucetByGateway(holderAddr, paidId, 1n)).to.be.revert(ethers);
  });

  it("rejects direct CALLs to all five non-view library selectors", async function () {
    const { owner, libraries } = await deployFixture();
    const selectors = [
      "mintPointsByGatewayWithOperator(address,address,uint256,address)",
      "mintPointsByAdmin(address,address,uint256)",
      "mintPointsByAdminWithOperator(address,address,uint256,address)",
      "faucetByGateway(address,address,uint256,uint256)",
      "mintFaucetByGateway(address,address,uint256,uint256)",
    ].map((signature) => ethers.id(signature).slice(0, 10));
    expect(selectors.length).to.equal(5);
    for (const selector of selectors) {
      await expect(owner.sendTransaction({ to: libraries.BeamioUserCardGatewayMintLib, data: selector })).to.be.revert(ethers);
    }
  });

  it("rejects currencies 9 through 15 and accepts 16 and 255", async function () {
    const [owner] = await ethers.getSigners();
    const { factory: gatewayFactory } = await deployFixture();
    const { factory } = await deployCardFactory();
    const gatewayAddr = await gatewayFactory.getAddress();
    for (const currency of [9, 10, 11, 12, 13, 14, 15]) {
      await expect(factory.deploy(METADATA_URI, currency, PRICE_E6, await owner.getAddress(), gatewayAddr)).to.be.revert(ethers);
    }
    for (const currency of [16, 255]) {
      const card = await factory.deploy(METADATA_URI, currency, PRICE_E6, await owner.getAddress(), gatewayAddr);
      await card.waitForDeployment();
      expect(await card.currency()).to.equal(BigInt(currency));
    }
  });
});
