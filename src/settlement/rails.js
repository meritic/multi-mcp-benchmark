// src/settlement/rails.js
import crypto from 'crypto';
import { ethers } from 'ethers';
import { request } from 'undici';

const USDC_ABI = [
  'function approve(address spender, uint256 value) external returns (bool)',
  'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature) external',
  'function authorizationState(address authorizer, bytes32 nonce) external view returns (bool)'
];

const CHANNEL_ABI = [
  'function openChannel(address vendor_, uint256 deposit_, uint256 ttlSeconds_) external returns (bytes32)',
  'function closeChannel(bytes32 channelId_, uint256 cumulativeAmount_, uint256 nonce_, bytes signature_) external',
  'event ChannelOpened(bytes32 indexed channelId, address indexed payer, address indexed vendor, uint256 deposit)'
];

// EIP-3009 TransferWithAuthorization typed-data schema (Circle USDC on Base)
const EIP3009_TYPES = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' }
  ]
};

// EIP-712 Off-Chain Channel Voucher schema (Rail 4)
const CHANNEL_VOUCHER_TYPES = {
  ChannelVoucher: [
    { name: 'channelId', type: 'bytes32' },
    { name: 'cumulativeAmount', type: 'uint256' },
    { name: 'nonce', type: 'uint256' }
  ]
};



export function getVendorPayout(symbol) {
  const sym = String(symbol || '').trim().toUpperCase();
  return process.env[`VENDOR_${sym}_PAYOUT_ADDRESS`];
}



let _provider = null;
export function getProvider() {
  if (_provider) return _provider;
  const chainId = Number(process.env.CHAIN_ID || 84532);
  const net = new ethers.Network(process.env.NETWORK_SLUG || 'base-sepolia', chainId);
  _provider = new ethers.JsonRpcProvider(process.env.BASE_RPC_URL, net, {
    staticNetwork: true,
    batchMaxCount: 1
  });
  return _provider;
}

// Serialized nonce queue for relayer on-chain submissions (prevents nonce races during Parallel Fan-Out)
let _txQueue = Promise.resolve();
function enqueueRelayerTx(fn) {
  const next = _txQueue.then(fn, fn);
  _txQueue = next.catch(() => {});
  return next;
}

export function usdToUsdcAtomic(usd) {
  return BigInt(Math.round(Number(usd) * 1_000_000));
}

function usdcDomain() {
  return {
    name: process.env.USDC_EIP712_NAME || 'USDC',
    version: process.env.USDC_EIP712_VERSION || '2',
    chainId: Number(process.env.CHAIN_ID || 84532),
    verifyingContract: process.env.USDC_ADDRESS
  };
}

function channelDomain() {
  return {
    name: 'MeriticBenchChannel',
    version: '1',
    chainId: Number(process.env.CHAIN_ID || 84532),
    verifyingContract: process.env.BILATERAL_CHANNEL_ADDRESS
  };
}

// ============================================================================
// SERVER-SIDE VERIFICATION GATES (Mounted inside mcp_fleet_server.js)
// ============================================================================

// Track highest settled voucher per channelId on the fleet server
const serverChannelState = new Map(); // channelId -> { payer, deposit, highestAmount, highestNonce }

export function registerServerChannel(channelId, payer, depositAtomic) {
  serverChannelState.set(channelId, {
    payer: payer.toLowerCase(),
    deposit: BigInt(depositAtomic),
    highestAmount: 0n,
    highestNonce: 0n
  });
}

/**
 * Rail 1: Prepaid Vendor API Keys (Baseline)
 */
export async function verifyApiKeyServer(req) {
  const t0 = performance.now();
  const key = String(req.headers['x-api-key'] || '');
  const expected = String(process.env.BENCH_API_KEY || '');
  
  const ok = key.length > 0 &&
    key.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(key), Buffer.from(expected));

  if (!ok) {
    return { ok: false, status: 401, body: { error: 'Invalid X-API-Key' } };
  }
  
  return {
    ok: true,
    telemetry: { verifyMs: performance.now() - t0, settleMs: 0, gasUsed: '0', gasUsd: 0 }
  };
}

/**
 * Shared x402 PaymentRequirements challenge generator (Rails 2 & 3)
 */
function buildX402Challenge(req, mcpMeta) {
  const payTo = mcpMeta.payTo || getVendorPayout(mcpMeta.code);
  return {
    x402Version: 1,
    accepts: [
      {
        scheme: 'exact',
        network: process.env.NETWORK_SLUG || 'base-sepolia',
        maxAmountRequired: usdToUsdcAtomic(mcpMeta.priceUsd).toString(),
        resource: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
        description: `${mcpMeta.name} (${mcpMeta.code}) lookup`,
        mimeType: 'application/json',
        payTo,
        maxTimeoutSeconds: 60,
        asset: process.env.USDC_ADDRESS,
        extra: {
          name: process.env.USDC_EIP712_NAME || 'USDC',
          version: process.env.USDC_EIP712_VERSION || '2'
        }
      }
    ]
  };
}

/**
 * Rail 2: Direct On-Chain x402 (Blocks on Base L2 EIP-3009 transferWithAuthorization finality)
 */
export async function verifyX402DirectServer(req, mcpMeta) {
  const header = req.headers['x-payment'];
  if (!header) {
    return { ok: false, status: 402, body: buildX402Challenge(req, mcpMeta) };
  }

  const tVerify0 = performance.now();
  let decoded;
  try {
    decoded = JSON.parse(Buffer.from(String(header), 'base64').toString('utf8'));
  } catch {
    return { ok: false, status: 400, body: { error: 'Malformed X-PAYMENT header' } };
  }

  const { authorization, signature } = decoded?.payload || {};
  const required = usdToUsdcAtomic(mcpMeta.priceUsd);
  const expectedPayTo = (mcpMeta.payTo || getVendorPayout(mcpMeta.code)).toLowerCase();

  const recovered = ethers.verifyTypedData(
    usdcDomain(),
    EIP3009_TYPES,
    {
      from: authorization.from,
      to: authorization.to,
      value: BigInt(authorization.value),
      validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore),
      nonce: authorization.nonce
    },
    signature
  );

  if (
    recovered.toLowerCase() !== authorization.from.toLowerCase() ||
    authorization.to.toLowerCase() !== expectedPayTo ||
    BigInt(authorization.value) < required
  ) {
    return { ok: false, status: 402, body: { error: 'Invalid EIP-3009 authorization' } };
  }
  const verifyMs = performance.now() - tVerify0;

  // Submit transferWithAuthorization on Base L2 & wait for 1 block confirmation
  const tSettle0 = performance.now();
  const relayer = new ethers.Wallet(process.env.RELAYER_PRIVATE_KEY, getProvider());
  const usdc = new ethers.Contract(process.env.USDC_ADDRESS, USDC_ABI, relayer);

  const receipt = await enqueueRelayerTx(async () => {
    const tx = await usdc.transferWithAuthorization(
      authorization.from,
      authorization.to,
      BigInt(authorization.value),
      BigInt(authorization.validAfter),
      BigInt(authorization.validBefore),
      authorization.nonce,
      signature
    );
    return await tx.wait(1);
  });

  const settleMs = performance.now() - tSettle0;
  const gasUsed = receipt.gasUsed ?? 0n;
  const gasPrice = receipt.gasPrice ?? receipt.effectiveGasPrice ?? 0n;
  const ethCost = Number(ethers.formatEther(gasUsed * gasPrice));
  const gasUsd = ethCost * Number(process.env.ETH_USD_PRICE || 3200);

  return {
    ok: true,
    telemetry: {
      verifyMs,
      settleMs,
      txHash: receipt.hash,
      gasUsed: gasUsed.toString(),
      gasUsd: Number(gasUsd.toFixed(8))
    }
  };
}

/**
 * Rail 3: Optimistic Facilitator x402 (Sync /verify RTT via CDP Facilitator + async /settle)
 */
export async function verifyX402OptimisticServer(req, mcpMeta) {
  const header = req.headers['x-payment'];
  if (!header) {
    return { ok: false, status: 402, body: buildX402Challenge(req, mcpMeta) };
  }

  let paymentPayload;
  try {
    paymentPayload = JSON.parse(Buffer.from(String(header), 'base64').toString('utf8'));
  } catch {
    return { ok: false, status: 400, body: { error: 'Malformed X-PAYMENT header' } };
  }

  const paymentRequirements = buildX402Challenge(req, mcpMeta).accepts[0];
  const facilitatorUrl = (process.env.X402_FACILITATOR_URL || 'https://x402.org/facilitator').replace(/\/+$/, '');
  const authHeaders = {
    'content-type': 'application/json',
    ...(process.env.X402_FACILITATOR_API_KEY
      ? { authorization: `Bearer ${process.env.X402_FACILITATOR_API_KEY}` }
      : {})
  };

  // Synchronous off-chain verification RTT to public facilitator
  const tVerify0 = performance.now();
  const verifyRes = await request(`${facilitatorUrl}/verify`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ x402Version: 1, paymentPayload, paymentRequirements })
  });
  const verifyJson = await verifyRes.body.json();
  const verifyMs = performance.now() - tVerify0;

  if (verifyRes.statusCode !== 200 || !verifyJson?.isValid) {
    return {
      ok: false,
      status: 402,
      body: { error: 'Facilitator rejected payment', details: verifyJson }
    };
  }

  // Fire-and-forget asynchronous /settle (does NOT block MCP response!)
  request(`${facilitatorUrl}/settle`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ x402Version: 1, paymentPayload, paymentRequirements })
  }).catch(() => {});

  return {
    ok: true,
    telemetry: {
      verifyMs,
      settleMs: 0, // Optimistic: settled asynchronously
      txHash: null,
      gasUsed: '0',
      gasUsd: 0
    }
  };
}

/**
 * Rail 4: Bilateral Escrow Channel (Local <1 ms EIP-712 voucher verification)
 */
export async function verifyChannelVoucherServer(req, mcpMeta) {
  const t0 = performance.now();
  const raw = req.headers['x-channel-voucher'];
  const expectedVendor = mcpMeta.payTo || getVendorPayout(mcpMeta.code);
  
  if (!raw) {
    return {
      ok: false,
      status: 402,
      body: {
        error: 'Channel voucher required',
        channelContract: process.env.BILATERAL_CHANNEL_ADDRESS,
        vendor: expectedVendor,
        priceAtomic: usdToUsdcAtomic(mcpMeta.priceUsd).toString()
      }
    };
  }

  const voucher = JSON.parse(Buffer.from(String(raw), 'base64').toString('utf8'));
  const state = serverChannelState.get(voucher.channelId);
  if (!state) {
    return { ok: false, status: 402, body: { error: 'Unknown or unopened channelId' } };
  }

  const cumulative = BigInt(voucher.cumulativeAmount);
  const nonce = BigInt(voucher.nonce);
  const required = usdToUsdcAtomic(mcpMeta.priceUsd);

  const signer = ethers.verifyTypedData(
    channelDomain(),
    CHANNEL_VOUCHER_TYPES,
    { channelId: voucher.channelId, cumulativeAmount: cumulative, nonce },
    voucher.signature
  );

  if (signer.toLowerCase() !== state.payer) {
    return { ok: false, status: 401, body: { error: 'Invalid voucher signer' } };
  }
  if (nonce <= state.highestNonce || cumulative - state.highestAmount < required) {
    return { ok: false, status: 402, body: { error: 'Insufficient voucher increment' } };
  }
  if (cumulative > state.deposit) {
    return { ok: false, status: 402, body: { error: 'Channel deposit exhausted' } };
  }

  state.highestAmount = cumulative;
  state.highestNonce = nonce;

  return {
    ok: true,
    telemetry: { verifyMs: performance.now() - t0, settleMs: 0, gasUsed: '0', gasUsd: 0 }
  };
}

// ============================================================================
// CLIENT-SIDE ADAPTERS (Used by Orchestrator & A2A Sub-Agent)
// ============================================================================

export async function callMcpWithApiKey(url, toolName, args) {
  const t0 = performance.now();
  const res = await request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': process.env.BENCH_API_KEY
    },
    body: JSON.stringify({ tool: toolName, arguments: args })
  });
  const data = await res.body.json();
  return {
    status: res.statusCode,
    data,
    hopTiming: {
      totalMs: performance.now() - t0,
      challengeMs: 0,
      signMs: 0,
      serverVerifyMs: data?._bench?.verifyMs || 0,
      serverSettleMs: data?._bench?.settleMs || 0,
      gasUsd: 0,
      txHash: null
    }
  };
}

/**
 * Shared x402 Client (used for BOTH Rail 2 /x402-fin and Rail 3 /x402-opt)
 */
export async function callMcpWithX402(url, toolName, args, signerWallet) {
  const t0 = performance.now();

  // 1. Challenge RTT (HTTP 402 Payment Required)
  const tChal0 = performance.now();
  const chalRes = await request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tool: toolName, arguments: args })
  });
  const challenge = await chalRes.body.json();
  const challengeMs = performance.now() - tChal0;

  if (chalRes.statusCode !== 402 || !challenge?.accepts?.[0]) {
    return { status: chalRes.statusCode, data: challenge, hopTiming: { totalMs: performance.now() - t0, challengeMs } };
  }

  // 2. Sign EIP-3009 TransferWithAuthorization off-chain
  const tSign0 = performance.now();
  const reqSpec = challenge.accepts[0];
  const nowSec = Math.floor(Date.now() / 1000);
  const auth = {
    from: signerWallet.address,
    to: reqSpec.payTo,
    value: BigInt(reqSpec.maxAmountRequired),
    validAfter: BigInt(nowSec - 60),
    validBefore: BigInt(nowSec + 300),
    nonce: ethers.hexlify(ethers.randomBytes(32))
  };

  const signature = await signerWallet.signTypedData(usdcDomain(), EIP3009_TYPES, auth);
  const paymentPayload = {
    x402Version: 1,
    scheme: 'exact',
    network: reqSpec.network,
    payload: {
      signature,
      authorization: {
        from: auth.from,
        to: auth.to,
        value: auth.value.toString(),
        validAfter: auth.validAfter.toString(),
        validBefore: auth.validBefore.toString(),
        nonce: auth.nonce
      }
    }
  };
  const encodedHeader = Buffer.from(JSON.stringify(paymentPayload)).toString('base64');
  const signMs = performance.now() - tSign0;

  // 3. Retry with X-PAYMENT header
  const paidRes = await request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-payment': encodedHeader
    },
    body: JSON.stringify({ tool: toolName, arguments: args })
  });
  const data = await paidRes.body.json();

  return {
    status: paidRes.statusCode,
    data,
    hopTiming: {
      totalMs: performance.now() - t0,
      challengeMs,
      signMs,
      serverVerifyMs: data?._bench?.verifyMs || 0,
      serverSettleMs: data?._bench?.settleMs || 0,
      gasUsd: data?._bench?.gasUsd || 0,
      txHash: data?._bench?.txHash || null
    }
  };
}

/**
 * Rail 4 Client: Opens on-chain USDC lock (cold start) & streams signed EIP-712 vouchers (warm)
 */
export class BilateralChannelClient {
  constructor(signerWallet, fleetBaseUrl) {
    this.wallet = new ethers.NonceManager(signerWallet.connect(getProvider()));
    this.fleetBaseUrl = fleetBaseUrl.replace(/\/+$/, '');
    this.openChannels = new Map();
    this._txChain = Promise.resolve();
    this._approvedMax = false;
  }

  _enqueueTx(fn) {
    const next = this._txChain.then(fn, fn);
    this._txChain = next.catch(() => {});
    return next;
  }

  async openChannelOnChain(payeeAddress, depositUnits = 1_000_000n, durationSec = 86400n) {
    const payee = ethers.getAddress(payeeAddress);
    if (this.openChannels.has(payee)) {
      return this.openChannels.get(payee);
    }

    return this._enqueueTx(async () => {
      if (this.openChannels.has(payee)) {
        return this.openChannels.get(payee);
      }

      const channelAddr = process.env.BILATERAL_CHANNEL_CONTRACT_ADDRESS;
      const usdcAddr = process.env.BASE_SEPOLIA_USDC_ADDRESS;
      if (!channelAddr) throw new Error('BILATERAL_CHANNEL_CONTRACT_ADDRESS is not set');

      const usdc = new ethers.Contract(usdcAddr, ERC20_ABI, this.wallet);
      const channelContract = new ethers.Contract(channelAddr, CHANNEL_ABI, this.wallet);

      const t0 = performance.now();
      let approveGas = 0n;

      if (!this._approvedMax) {
        const approveTx = await usdc.approve(channelAddr, ethers.MaxUint256);
        const approveReceipt = await approveTx.wait();
        approveGas = approveReceipt.gasUsed;
        this._approvedMax = true;
      }

      const openTx = await channelContract.openChannel(payee, depositUnits, durationSec);
      const openReceipt = await openTx.wait();
      const openLatencyMs = performance.now() - t0;

      const parsed = openReceipt.logs
        .map((l) => {
          try {
            return channelContract.interface.parseLog(l);
          } catch {
            return null;
          }
        })
        .find((e) => e && e.name === 'ChannelOpened');

      if (!parsed) throw new Error('ChannelOpened event not found in receipt');

      const channelId = parsed.args.channelId;
      const state = {
        channelId,
        payee,
        deposit: depositUnits,
        cumulativeAmount: 0n,
        nonce: 0n,
        openTxHash: openReceipt.hash,
        openGasUsed: approveGas + openReceipt.gasUsed,
        openLatencyMs
      };
      this.openChannels.set(payee, state);
      return state;
    });
  }

  async signChannelPayment(payeeAddress, incrementUnits = 5_000n) {
    const state = await this.openChannelOnChain(payeeAddress);
    const channelAddr = process.env.BILATERAL_CHANNEL_CONTRACT_ADDRESS;
    const payerAddress = await this.wallet.getAddress();

    state.cumulativeAmount += BigInt(incrementUnits);
    state.nonce += 1n;

    const domain = {
      name: 'MeriticBilateralChannel',
      version: '1',
      chainId: CHAIN_ID,
      verifyingContract: channelAddr
    };
    const types = {
      ChannelState: [
        { name: 'channelId', type: 'bytes32' },
        { name: 'payer', type: 'address' },
        { name: 'payee', type: 'address' },
        { name: 'cumulativeAmount', type: 'uint256' },
        { name: 'nonce', type: 'uint256' }
      ]
    };
    const value = {
      channelId: state.channelId,
      payer: payerAddress,
      payee: state.payee,
      cumulativeAmount: state.cumulativeAmount,
      nonce: state.nonce
    };

    const signature = await this.wallet.signTypedData(domain, types, value);
    return {
      channelId: state.channelId,
      payer: payerAddress,
      payee: state.payee,
      cumulativeAmount: state.cumulativeAmount.toString(),
      nonce: state.nonce.toString(),
      signature,
      openTxHash: state.openTxHash,
      openGasUsed: state.openGasUsed.toString(),
      openLatencyMs: state.openLatencyMs
    };
  }

  async payAndCall({ mcpSymbol, payeeAddress, toolName, args, priceUnits = 5_000n }) {
    const voucher = await this.signChannelPayment(payeeAddress, priceUnits);
    const url = `${this.fleetBaseUrl}/mcp/${mcpSymbol}`;
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: { name: toolName, arguments: args }
    });

    const t0 = performance.now();
    const res = await request(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-payment-rail': 'channel',
        'x-channel-state': Buffer.from(JSON.stringify(voucher)).toString('base64')
      },
      body
    });
    const text = await res.body.text();
    const rttMs = performance.now() - t0;

    return {
      status: res.statusCode,
      rttMs,
      body: JSON.parse(text),
      settlementMeta: {
        channelId: voucher.channelId,
        nonce: voucher.nonce,
        cumulativeAmount: voucher.cumulativeAmount,
        openTxHash: voucher.openTxHash,
        openGasUsed: voucher.openGasUsed,
        openLatencyMs: voucher.openLatencyMs
      }
    };
  }

  async closeChannelOnChain(payeeAddress) {
    const payee = ethers.getAddress(payeeAddress);
    const state = this.openChannels.get(payee);
    if (!state || state.nonce === 0n) return null;

    return this._enqueueTx(async () => {
      const voucher = await this.signChannelPayment(payee, 0n);
      const channelAddr = process.env.BILATERAL_CHANNEL_CONTRACT_ADDRESS;
      const channelContract = new ethers.Contract(channelAddr, CHANNEL_ABI, this.wallet);

      const t0 = performance.now();
      const closeTx = await channelContract.closeWithState(
        state.channelId,
        BigInt(voucher.cumulativeAmount),
        BigInt(voucher.nonce),
        voucher.signature
      );
      const closeReceipt = await closeTx.wait();
      const closeLatencyMs = performance.now() - t0;
      this.openChannels.delete(payee);

      return {
        closeTxHash: closeReceipt.hash,
        closeGasUsed: closeReceipt.gasUsed.toString(),
        closeLatencyMs
      };
    });
  }
}