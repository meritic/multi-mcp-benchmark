// src/orchestrator/topologies.js
import { ethers } from 'ethers';
import { request } from 'undici';
import {
  callMcpWithApiKey,
  callMcpWithX402,
  BilateralChannelClient
} from '../settlement/rails.js';

const FLEET_BASE_URL = (
  process.env.FLEET_BASE_URL || `http://127.0.0.1:${process.env.FLEET_PORT || 8080}`
).replace(/\/+$/, '');

const MERITIC_EDGE_URL = (process.env.MERITIC_EDGE_URL || 'https://test.meritic.xyz').replace(/\/+$/, '');
const MERITIC_SERVICE_ID = process.env.MERITIC_SERVICE_ID || 'MRTC';
const MERITIC_API_KEY = process.env.MERITIC_API_KEY || '';
const MERITIC_BUYER_EMAIL = process.env.MERITIC_BUYER_EMAIL || 'bench@brokerage.com';

export const PRICES = {
  FURN: 0.005,
  PRCL: 0.005,
  SPAT: 0.005,
  ADDR: 0.005,
  ZONE: 0.005,
  LIEN: 0.005,
  OPTV: 0.001,
  SECF: 0.001,
  MTGR: 0.005,
  RYLD: 0.005,
  UNDW: 0.015
};

export function getVendorPayout(symbol) {
  const sym = String(symbol || '').trim().toUpperCase();
  if (process.env[`VENDOR_${sym}_PAYOUT_ADDRESS`]) {
    return process.env[`VENDOR_${sym}_PAYOUT_ADDRESS`];
  }
  if (sym === 'CAP_TEST') {
    return process.env.VENDOR_OPTV_PAYOUT_ADDRESS;
  }
  if (sym.startsWith('COLD_')) {
    const codes = Object.keys(PRICES);
    const idx = Number(sym.split('_')[1] || 0) % codes.length;
    return process.env[`VENDOR_${codes[idx]}_PAYOUT_ADDRESS`];
  }
  return undefined;
}

/**
 * Helper: Calls Meritic's Edge Balance Gate (in GCP us-central1) to get signed X-Meritic-Proofs.
 */
async function meriticEdgeClear(splits, totalUsd, delegationToken = null) {
  const t0 = performance.now();
  const res = await request(`${MERITIC_EDGE_URL}/api/v1/services/${encodeURIComponent(MERITIC_SERVICE_ID)}/credits/consume`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-meritic-api-key': MERITIC_API_KEY,
        ...(delegationToken ? { 'x-meritic-token': delegationToken } : {})
      },
      body: JSON.stringify({
        userEmail: MERITIC_BUYER_EMAIL,
        creditsType: 'cash',
        amount: totalUsd,
        unitCreditPriceUsd: 1.0,
        splits
      })
    }
  );
  const data = await res.body.json();
  return { status: res.statusCode, data, edgeCallMs: performance.now() - t0 };
}



async function meriticOpenSession(maxBudgetUsd, maxCalls = 10, allowedProviders = []) {
  const t0 = performance.now();
  const res = await request(
    `${MERITIC_EDGE_URL}/api/v1/services/${encodeURIComponent(MERITIC_SERVICE_ID)}/sessions`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-meritic-api-key': MERITIC_API_KEY
      },
      body: JSON.stringify({
        userEmail: MERITIC_BUYER_EMAIL,
        maxBudgetUsd,
        maxCalls,
        allowedProviders,
        ttlSeconds: 300
      })
    }
  );
  const data = await res.body.json();
  return { status: res.statusCode, data, sessionOpenMs: performance.now() - t0 };
}





async function callMcpWithMeriticProof(url, toolName, args, proofToken) {
  const t0 = performance.now();
  const res = await request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-meritic-proof': proofToken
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
      serverSettleMs: 0,
      gasUsd: 0,
      txHash: null
    }
  };
}

export function createOrchestratorContext() {
  const wallet = process.env.ORCHESTRATOR_PRIVATE_KEY
    ? new ethers.Wallet(process.env.ORCHESTRATOR_PRIVATE_KEY)
    : ethers.Wallet.createRandom();
  const channelClient = new BilateralChannelClient(wallet, FLEET_BASE_URL);
  return { wallet, channelClient };
}

async function invokeSingleHop(rail, code, toolName, args, ctx, meriticProof = null) {
  const url = `${FLEET_BASE_URL}/${rail}/mcp/${code}`;
  if (rail === 'apikey') return await callMcpWithApiKey(url, toolName, args);
  if (rail === 'x402-fin' || rail === 'x402-opt') {
    return await callMcpWithX402(url, toolName, args, ctx.wallet);
  }
  if (rail === 'channel') {
    return await ctx.channelClient.callMcp(url, code, PRICES[code], toolName, args);
  }
  if (rail === 'meritic') {
    return await callMcpWithMeriticProof(url, toolName, args, meriticProof);
  }
  throw new Error(`Unsupported rail: ${rail}`);
}





// ============================================================================
// TOPOLOGY 1: PARALLEL FAN-OUT (parallel-3 or parallel-5)
// ============================================================================
export async function runParallelFanOut(rail, ctx, fanOutCount = 3) {
  const codes = fanOutCount === 5 ? ['FURN', 'PRCL', 'SPAT', 'MTGR', 'RYLD']  : ['FURN', 'PRCL', 'SPAT'];
  const t0 = performance.now();
  const hops = [];
  let edgePreClearMs = 0;

  let proofMap = {};
  
  if (rail === 'meritic') {
    const splits = codes.map((c) => ({
      providerId: c,
      recipient: getVendorPayout(c), 
      amountUsd: PRICES[c],
      role: 'data_provider'
    }));
	
    const totalUsd = Number(codes.reduce((s, c) => s + PRICES[c], 0).toFixed(6));
    const cleared = await meriticEdgeClear(splits, totalUsd);

    edgePreClearMs = cleared.edgeCallMs;
	
    if (cleared.status !== 200) {
      return { ok: false, error: cleared.data, totalMs: performance.now() - t0 };
    }
    for (const p of cleared.data.clearingProofs || []) {
      proofMap[p.providerId] = p.proofToken;
    }
  }

  const results = await Promise.all(
    codes.map(async (c) => {
      const out = await invokeSingleHop(rail, c, 'lookup', { listingId: 'L-104' }, ctx, proofMap[c]);
      hops.push({ code: c, status: out.status, ...out.hopTiming });
      return out;
    })
  );

  const ok = results.every((r) => r.status === 200);
  const totalGasUsd = hops.reduce((s, h) => s + Number(h.gasUsd || 0), 0);

  return {
    ok,
    topology: `parallel-${fanOutCount}`,
    rail,
    totalMs: performance.now() - t0,
    edgePreClearMs,
    totalGasUsd,
    hops
  };
}

// ============================================================================
// TOPOLOGY 2: SEQUENTIAL CHAINING (ADDR -> ZONE -> LIEN)
// ============================================================================
export async function runSequentialChain(rail, ctx) {
  const t0 = performance.now();
  const hops = [];
  let edgePreClearMs = 0;
  let proofMap = {};

  if (rail === 'meritic') {
    const codes = ['ADDR', 'ZONE', 'LIEN'];
    const splits = codes.map((c) => ({
      providerId: c,
      recipient: getVendorPayout(c),
      amountUsd: PRICES[c],
      role: 'data_provider'
    }));
    const cleared = await meriticEdgeClear(splits, 0.015);
    edgePreClearMs = cleared.edgeCallMs;
    if (cleared.status !== 200) {
      return { ok: false, error: cleared.data, totalMs: performance.now() - t0 };
    }
    for (const p of cleared.data.clearingProofs || []) proofMap[p.providerId] = p.proofToken;
  }

  // Step 1: Address Registry -> parcelId
  const r1 = await invokeSingleHop(rail, 'ADDR', 'resolve_parcel', { address: '402 Congress Ave' }, ctx, proofMap.ADDR);
  hops.push({ code: 'ADDR', status: r1.status, ...r1.hopTiming });
  if (r1.status !== 200) return { ok: false, topology: 'serial-3', rail, totalMs: performance.now() - t0, hops };

  // Step 2: Zoning & Permits(parcelId) -> zoneCode
  const parcelId = r1.data?.result?.parcelId || 'APN-7731-02';
  const r2 = await invokeSingleHop(rail, 'ZONE', 'check_str_rules', { parcelId }, ctx, proofMap.ZONE);
  hops.push({ code: 'ZONE', status: r2.status, ...r2.hopTiming });
  if (r2.status !== 200) return { ok: false, topology: 'serial-3', rail, totalMs: performance.now() - t0, hops };

  // Step 3: Tax & Liens(zoneCode)
  const zoneCode = r2.data?.result?.zoneCode || 'SF-3-NP';
  const r3 = await invokeSingleHop(rail, 'LIEN', 'score_title_risk', { zoneCode }, ctx, proofMap.LIEN);
  hops.push({ code: 'LIEN', status: r3.status, ...r3.hopTiming });

  const totalGasUsd = hops.reduce((s, h) => s + Number(h.gasUsd || 0), 0);
  return {
    ok: r3.status === 200,
    topology: 'serial-3',
    rail,
    totalMs: performance.now() - t0,
    edgePreClearMs,
    totalGasUsd,
    hops
  };
}

// ============================================================================
// TOPOLOGY 3: ITERATIVE REASONING LOOP (K = 1 -> 10 dynamic alternating hops)
// ============================================================================
export async function runIterativeLoop(rail, ctx, maxSteps = 10) {
  const t0 = performance.now();
  const hops = [];
  const cumulativeMsByStep = [];
  let sessionToken = null;
  let sessionOpenMs = 0;

  if (rail === 'meritic') {
    const sess = await meriticOpenSession(maxSteps * 0.002, maxSteps, ['OPTV', 'SECF']);
    sessionOpenMs = sess.sessionOpenMs;
    if (sess.status !== 201) {
      return { ok: false, topology: `loop-${maxSteps}`, rail, error: sess.data, totalMs: performance.now() - t0 };
    }
    sessionToken = sess.data.delegationToken;
  }

  for (let step = 1; step <= maxSteps; step++) {
    const code = step % 2 === 1 ? 'OPTV' : 'SECF';
    let proofToken = null;
    let stepEdgeMs = 0;

    // In a dynamic loop, the orchestrator does not know total steps upfront -> clears per step via session token
    if (rail === 'meritic') {
      const cleared = await meriticEdgeClear(
        [{ providerId: code, recipient: getVendorPayout(code), amountUsd: PRICES[code], role: 'data_provider' }],
        PRICES[code],
        sessionToken
      );
      stepEdgeMs = cleared.edgeCallMs;
      if (cleared.status !== 200) {
        return { ok: false, topology: `loop-${maxSteps}`, rail, haltedAtStep: step, totalMs: performance.now() - t0, hops };
      }
      proofToken = cleared.data.clearingProofs?.[0]?.proofToken;
    }

    const res = await invokeSingleHop(rail, code, 'query', { ticker: 'NVDA', step }, ctx, proofToken);
    hops.push({ step, code, status: res.status, edgeMs: stepEdgeMs, ...res.hopTiming });
    cumulativeMsByStep.push(Number((performance.now() - t0).toFixed(2)));
    if (res.status !== 200) {
      return { ok: false, topology: `loop-${maxSteps}`, rail, haltedAtStep: step, totalMs: performance.now() - t0, hops, cumulativeMsByStep };
    }
  }

  const totalGasUsd = hops.reduce((s, h) => s + Number(h.gasUsd || 0), 0);
  return {
    ok: true,
    topology: `loop-${maxSteps}`,
    rail,
    totalMs: performance.now() - t0,
    sessionOpenMs,
    totalGasUsd,
    cumulativeMsByStep,
    hops
  };
}

// ============================================================================
// METRIC PILLAR 04: HARD SPEND-CAP TEST ($0.005 budget across 10 x $0.001 loop)
// Expected exact halt at Step 6 with $0.00 overage
// ============================================================================
export async function runHardCapTest(rail, ctx) {
  const budgetUsd = 0.005;
  const stepPriceUsd = 0.001;
  const maxSteps = 10;
  let paidSteps = 0;
  let haltStep = null;

  let sessionToken = null;
  
  if (rail === 'meritic') {
    const sess = await meriticOpenSession(budgetUsd, maxSteps, ['OPTV', 'SECF']);
    sessionToken = sess.data?.delegationToken;
  } else if (rail === 'channel') {
    // Open a dedicated $0.005 capped channel for this test
    await ctx.channelClient.openChannelOnChain('CAP_TEST', budgetUsd);
  }

  for (let step = 1; step <= maxSteps; step++) {
    const code = step % 2 === 1 ? 'OPTV' : 'SECF';
    if (rail === 'meritic') {
      const cleared = await meriticEdgeClear(
        [{ providerId: code, recipient: getVendorPayout(code), amountUsd: stepPriceUsd, role: 'data_provider' }],
        stepPriceUsd,
        sessionToken
      );
      if (cleared.status !== 200) {
        haltStep = step;
        break;
      }
      paidSteps++;
    } else if (rail === 'channel') {
      const url = `${FLEET_BASE_URL}/channel/mcp/${code}`;
      const res = await ctx.channelClient.callMcp(url, 'CAP_TEST', stepPriceUsd, 'query', { step });
      if (res.status !== 200) {
        haltStep = step;
        break;
      }
      paidSteps++;
    } else {
      // Prepaid API Key & stateless x402 do not enforce a native $0.005 per-prompt cap
      const res = await invokeSingleHop(rail, code, 'query', { step }, ctx);
      if (res.status !== 200) {
        haltStep = step;
        break;
      }
      paidSteps++;
    }
  }

  const totalSpentUsd = Number((paidSteps * stepPriceUsd).toFixed(6));
  const overageUsd = Number(Math.max(0, totalSpentUsd - budgetUsd).toFixed(6));

  return {
    topology: 'cap-test',
    rail,
    budgetUsd,
    paidSteps,
    haltStep,
    totalSpentUsd,
    overageUsd,
    passedExactStep6: haltStep === 6 && overageUsd === 0
  };
}

// ============================================================================
// TOPOLOGY 4: DELEGATED SUB-AGENT HANDOFF (Primary -> UNDW -> MTGR + RYLD)
// ============================================================================
export async function runDelegatedA2A(rail, ctx) {
	const t0 = performance.now();
	let edgePreClearMs = 0;
	let proofToken = null;
	const subProofs = {};
	
	if (rail === 'meritic') {
	  const splits = [
	    { providerId: 'UNDW', recipient: getVendorPayout('UNDW'), amountUsd: 0.005, role: 'sub_agent' },
	    { providerId: 'MTGR', recipient: getVendorPayout('MTGR'), amountUsd: 0.005, role: 'data_provider' },
	    { providerId: 'RYLD', recipient: getVendorPayout('RYLD'), amountUsd: 0.005, role: 'data_provider' }
	  ];
	  const cleared = await meriticEdgeClear(splits, 0.015);
	  edgePreClearMs = cleared.edgeCallMs;
	  if (cleared.status !== 200) {
	    return { ok: false, topology: 'a2a', rail, error: cleared.data, totalMs: performance.now() - t0 };
	  }
	  for (const p of cleared.data.clearingProofs || []) {
	    if (p.providerId === 'UNDW') proofToken = p.proofToken;
	    else subProofs[p.providerId] = p.proofToken;
	  }
	}
	
	const out = await invokeSingleHop(
	  rail,
	  'UNDW',
	  'underwrite_deal',
	  { propertyId: 'P-902' },
	  ctx,
	  proofToken,
	  subProofs
	);
	
	
	const subHops = out.data?._bench?.subHops || [];
	const totalGasUsd = Number(out.hopTiming?.gasUsd || 0) + subHops.reduce((s, h) => s + Number(h.gasUsd || 0), 0);
	
	return {
		ok: out.status === 200,
		topology: 'a2a',
		rail,
		totalMs: performance.now() - t0,
		edgePreClearMs,
		totalGasUsd,
		hops: [{ code: 'UNDW', status: out.status, ...out.hopTiming }, ...subHops]
	};
}