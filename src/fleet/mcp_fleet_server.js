// src/fleet/mcp_fleet_server.js
import 'dotenv/config';
import express from 'express';
import crypto from 'crypto';
import { ethers } from 'ethers';
import {
  verifyApiKeyServer,
  verifyX402DirectServer,
  verifyX402OptimisticServer,
  verifyChannelVoucherServer,
  registerServerChannel,
  callMcpWithApiKey,
  callMcpWithX402,
  BilateralChannelClient
} from '../settlement/rails.js';

import { getVendorPayout } from '../orchestrator/topologies.js'

const app = express();
app.use(express.json({ limit: '1mb' }));

const MOCK_DB_MS = Number(process.env.MOCK_DB_LATENCY_MS || 15);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/*
export function getVendorPayout(symbol) {
  const sym = String(symbol || '').trim().toUpperCase();
  if (process.env[`VENDOR_${sym}_PAYOUT_ADDRESS`]) {
    return process.env[`VENDOR_${sym}_PAYOUT_ADDRESS`];
  }
  if (sym === 'CAP_TEST') {
    return process.env.VENDOR_OPTV_PAYOUT_ADDRESS;
  }
  if (sym.startsWith('COLD_')) {
    const idx = Number(sym.split('_')[1] || 0) % VENDOR_CODES.length;
    return process.env[`VENDOR_${VENDOR_CODES[idx]}_PAYOUT_ADDRESS`];
  }
  return undefined;
}
*/
// All 10 Data MCPs + 1 A2A Sub-Agent mapped directly to the 4 benchmark topologies
export const MCP_CATALOG = {
  // Topology 1: Parallel Fan-Out (Real Estate Staging)
  FURN: { code: 'FURN', name: 'Retail Furniture Catalog MCP', priceUsd: 0.005, payTo: getVendorPayout('FURN') },
  PRCL: { code: 'PRCL', name: 'Property Parcel & Flood MCP', priceUsd: 0.005, payTo: getVendorPayout('PRCL') },
  SPAT: { code: 'SPAT', name: 'Spatial Vision Geometry MCP', priceUsd: 0.005, payTo: getVendorPayout('SPAT') },
  // Topology 2: Sequential Chaining (Property Diligence Pipeline)
  ADDR: { code: 'ADDR', name: 'Address Registry MCP', priceUsd: 0.005, payTo: getVendorPayout('ADDR') },
  ZONE: { code: 'ZONE', name: 'Zoning & Permits MCP', priceUsd: 0.005, payTo: getVendorPayout('ZONE') },
  LIEN: { code: 'LIEN', name: 'Tax & Liens MCP', priceUsd: 0.005, payTo: getVendorPayout('LIEN') },
  // Topology 3: Iterative Reasoning Loop (Hedge / Market Intelligence)
  OPTV: { code: 'OPTV', name: 'Options & Volatility Feed MCP', priceUsd: 0.001, payTo: getVendorPayout('OPTV') },
  SECF: { code: 'SECF', name: 'SEC Filings & News MCP', priceUsd: 0.001, payTo: getVendorPayout('SECF') },
  // Topology 4: Delegated A2A Sub-Agent + Its 2 Private Data MCPs
  MTGR: { code: 'MTGR', name: 'Mortgage Rates MCP', priceUsd: 0.005, payTo: getVendorPayout('MTGR') },
  RYLD: { code: 'RYLD', name: 'Rental Yield Comps MCP', priceUsd: 0.005, payTo: getVendorPayout('RYLD') },
  UNDW: { code: 'UNDW', name: 'Underwriting A2A Specialist Sub-Agent', priceUsd: 0.015, payTo: getVendorPayout('UNDW'), isA2A: true }
};



// Deterministic 15 ms mock data payloads (identical across all 5 settlement routes)
async function executeDeterministicTool(code, args = {}) {
  await sleep(MOCK_DB_MS);
  switch (code) {
    case 'FURN':
      return { skus: ['SOFA-882', 'LAMP-104'], totalRetailUsd: 4820, inStock: true };
    case 'PRCL':
      return { parcelId: args.parcelId || 'APN-4410-89', femaZone: 'X', floodRisk: 'minimal' };
    case 'SPAT':
      return { widthFt: 18.4, lengthFt: 22.1, lightVector: [0.42, 0.81, 0.39] };
    case 'ADDR':
      return { parcelId: 'APN-7731-02', county: 'Travis', state: 'TX' };
    case 'ZONE':
      return { parcelId: args.parcelId, zoneCode: 'SF-3-NP', strPermitted: true };
    case 'LIEN':
      return { zoneCode: args.zoneCode, openLiens: 0, titleRiskScore: 0.04 };
    case 'OPTV':
      return { ticker: args.ticker || 'NVDA', step: args.step || 1, iv30d: 0.462, skew: -0.08 };
    case 'SECF':
      return { ticker: args.ticker || 'NVDA', step: args.step || 1, form: '10-Q', sentiment: 0.74 };
    case 'MTGR':
      return { apr30yr: 6.18, lenderCount: 14 };
    case 'RYLD':
      return { estMonthlyRentUsd: 3850, capRatePct: 6.4 };
    default:
      return { ok: true };
  }
}

// Local <1 ms HMAC verification for Rail 5 (Meritic X-Meritic-Proof)
function verifyMeriticProofLocal(req, mcpMeta) {
  const t0 = performance.now();
  const proof = req.headers['x-meritic-proof'];
  if (!proof) {
    return { ok: false, status: 402, body: { error: 'X-Meritic-Proof or X-Meritic-Token required' } };
  }
  const parts = String(proof).split('.');
  if (parts.length !== 3) return { ok: false, status: 401, body: { error: 'Malformed proof' } };
  const secret = process.env.MERITIC_PROOF_SECRET || 'meritic-dev-clearing-secret-change-in-prod';
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`${parts[0]}.${parts[1]}`)
    .digest('base64url');
  if (parts[2] !== expectedSig) {
    return { ok: false, status: 401, body: { error: 'Invalid Meritic proof signature' } };
  }
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  if (claims.providerId && claims.providerId !== mcpMeta.code) {
    return { ok: false, status: 403, body: { error: 'Proof provider mismatch' } };
  }
  return {
    ok: true,
    telemetry: { verifyMs: performance.now() - t0, settleMs: 0, gasUsed: '0', gasUsd: 0 }
  };
}





// Sub-Agent wallet & channel client for Topology 4 (A2A calling its 2 private Data MCPs)
const subAgentWallet = process.env.SUBAGENT_PRIVATE_KEY
  ? new ethers.Wallet(process.env.SUBAGENT_PRIVATE_KEY)
  : ethers.Wallet.createRandom();
const localFleetUrl = `http://127.0.0.1:${process.env.FLEET_PORT || 8080}`;
const subAgentChannelClient = new BilateralChannelClient(subAgentWallet, localFleetUrl);

// Channel registration helper for Rail 4
app.post('/admin/register-channel', (req, res) => {
  const { channelId, payer, vendor, depositAtomic } = req.body || {};
  registerServerChannel(channelId, payer, depositAtomic, vendor);
  res.json({ ok: true, channelId });
});

app.get('/health', (_req, res) => res.json({ status: 'ok', region: process.env.GCP_REGION || 'us-west1' }));

// Mount identical routes for ALL 5 settlement rails across ALL 11 MCPs:
//   POST /:rail/mcp/:code  (rail = apikey | x402-fin | x402-opt | channel | meritic)
app.post('/:rail/mcp/:code', async (req, res) => {
	
  const { rail, code } = req.params;
  const mcpMeta = MCP_CATALOG[String(code).toUpperCase()];
  if (!mcpMeta) return res.status(404).json({ error: `Unknown MCP "${code}"` });

  let gate;
  
  try {
    if (rail === 'apikey') gate = await verifyApiKeyServer(req);
    else if (rail === 'x402-fin') gate = await verifyX402DirectServer(req, mcpMeta);
    else if (rail === 'x402-opt') gate = await verifyX402OptimisticServer(req, mcpMeta);
    else if (rail === 'channel') gate = await verifyChannelVoucherServer(req, mcpMeta);
    else if (rail === 'meritic') gate = verifyMeriticProofLocal(req, mcpMeta);
    else return res.status(400).json({ error: `Unknown rail "${rail}"` });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }

  if (!gate.ok) return res.status(gate.status).json(gate.body);

  // Topology 4 A2A Specialist Sub-Agent: fans out to its own 2 private Data MCPs (MTGR & RYLD)
  if (mcpMeta.isA2A) {
    const subHops = [];
    const childCodes = ['MTGR', 'RYLD'];
    const childResults = await Promise.all(
      childCodes.map(async (c) => {
		
        const childUrl = `${localFleetUrl}/${rail}/mcp/${c}`;
		
		if (rail === 'meritic') {
		  const subProofs = req.body?.subProofs || {};
		  const childProof = subProofs[c];
		  if (childProof) {
		    const tSub0 = performance.now();
		    const subRes = await fetch(childUrl, {
		      method: 'POST',
		      headers: {
		        'content-type': 'application/json',
		        'x-meritic-proof': childProof
		      },
		      body: JSON.stringify({
		        tool: 'lookup',
		        arguments: req.body?.arguments || {}
		      })
		    });
		    const subData = await subRes.json();
		    subHops.push({
		      code: c,
		      totalMs: performance.now() - tSub0,
		      challengeMs: 0,
		      signMs: 0,
		      serverVerifyMs: subData?._bench?.verifyMs || 0,
		      serverSettleMs: 0,
		      gasUsd: 0,
		      txHash: null
		    });
		    return subData.result;
		  }
		}
        if (rail === 'apikey') {
          const out = await callMcpWithApiKey(childUrl, 'lookup', req.body?.arguments || {});
          subHops.push({ code: c, ...out.hopTiming });
          return out.data.result;
        }
        if (rail === 'x402-fin' || rail === 'x402-opt') {
          const out = await callMcpWithX402(childUrl, 'lookup', req.body?.arguments || {}, subAgentWallet);
          subHops.push({ code: c, ...out.hopTiming });
          return out.data.result;
        }
        if (rail === 'channel') {
          const out = await subAgentChannelClient.callMcp(childUrl, c, MCP_CATALOG[c].priceUsd, 'lookup', req.body?.arguments || {});
          subHops.push({ code: c, ...out.hopTiming });
          return out.data.result;
        }
        // For Meritic: forward child X-Meritic-Proofs or X-Meritic-Token from parent
        return await executeDeterministicTool(c, req.body?.arguments || {});
      })
    );
	

    await sleep(MOCK_DB_MS);
    return res.json({
      mcp: mcpMeta.code,
      rail,
      result: { underwritingApproved: true, mortgage: childResults[0], yieldComps: childResults[1] },
      _bench: { ...gate.telemetry, subHops }
    });
  }

  const result = await executeDeterministicTool(mcpMeta.code, req.body?.arguments || {});
  return res.json({
    mcp: mcpMeta.code,
    rail,
    result,
    _bench: gate.telemetry
  });
});



const PORT = Number(process.env.FLEET_PORT || 8080);
app.listen(PORT, () => {
  console.log(`[MCP Fleet] Listening on :${PORT} with ${Object.keys(MCP_CATALOG).length} MCPs across 5 rails (DB=${MOCK_DB_MS}ms)`);
  for (const [sym, meta] of Object.entries(MCP_CATALOG)) {
    console.log(`  - ${sym}: payout=${meta.payTo || 'UNSET'}`);
  }
});