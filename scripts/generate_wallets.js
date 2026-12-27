import fs from 'node:fs';
import { ethers } from 'ethers';

const AGENT_WALLETS = [
  { envKey: 'ORCHESTRATOR_PRIVATE_KEY', role: 'Buyer Agent on us_east (Fund with Base ETH + USDC)' },
  { envKey: 'SUBAGENT_PRIVATE_KEY',     role: 'A2A Sub-Agent UNDW on us_west (Fund with Base ETH + USDC)' },
  { envKey: 'RELAYER_PRIVATE_KEY',      role: 'x402 Relayer on us_west (Fund with Base ETH for gas only)' }
];

const VENDOR_SYMBOLS = [
  'FURN', 'PRCL', 'SPAT', 'MTGR', 'RYLD',
  'ADDR', 'ZONE', 'LIEN', 'OPTV', 'SECF', 'UNDW'
];

const args = process.argv.slice(2);
const vendorsOnly = args.includes('--vendors-only');
const savedVendors = {};

if (!vendorsOnly) {
  console.log('# ==============================================================================');
  console.log('# GENERATED AGENT WALLETS (Copy into .env — NEVER commit private keys!)');
  console.log('# ==============================================================================\n');

  for (const { envKey, role } of AGENT_WALLETS) {
    const wallet = ethers.Wallet.createRandom();
    console.log(`# ${role}`);
    console.log(`# Public Address: ${wallet.address}`);
    console.log(`${envKey}=${wallet.privateKey}\n`);
  }
}

console.log('# ==============================================================================');
console.log('# PER-VENDOR WALLETS (10 Data MCPs + 1 A2A Sub-Agent)');
console.log('# ==============================================================================\n');

let defaultFallback = '';
for (const sym of VENDOR_SYMBOLS) {
  const wallet = ethers.Wallet.createRandom();
  if (sym === 'FURN') defaultFallback = wallet.address;
  savedVendors[sym] = { address: wallet.address, privateKey: wallet.privateKey };

  console.log(`VENDOR_${sym}_PAYOUT_ADDRESS=${wallet.address}`);
  console.log(`VENDOR_${sym}_PRIVATE_KEY=${wallet.privateKey}\n`);
}

console.log(`# Optional fallback if a specific symbol address is unset`);
console.log(`VENDOR_PAYOUT_ADDRESS=${defaultFallback}\n`);

fs.writeFileSync('vendor_wallets.secret.json', JSON.stringify(savedVendors, null, 2));
console.log('# Saved backup to vendor_wallets.secret.json (add *.secret.json to .gitignore!)');