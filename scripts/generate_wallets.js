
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

console.log('# ==============================================================================');
console.log('# GENERATED BENCHMARK WALLETS (Copy into .env — NEVER commit private keys!)');
console.log('# ==============================================================================\n');

for (const { envKey, role } of AGENT_WALLETS) {
  const wallet = ethers.Wallet.createRandom();
  console.log(`# ${role}`);
  console.log(`# Public Address: ${wallet.address}`);
  console.log(`${envKey}=${wallet.privateKey}\n`);
}

console.log('# ==============================================================================');
console.log('# PER-VENDOR PAYOUT ADDRESSES (10 Data MCPs + 1 A2A Sub-Agent)');
console.log('# ==============================================================================');

let defaultFallback = '';
for (const sym of VENDOR_SYMBOLS) {
  const wallet = ethers.Wallet.createRandom();
  if (sym === 'FURN') defaultFallback = wallet.address;
  console.log(`VENDOR_${sym}_PAYOUT_ADDRESS=${wallet.address}`);
}

console.log(`\n# Optional fallback if a specific symbol address is unset`);
console.log(`VENDOR_PAYOUT_ADDRESS=${defaultFallback}\n`);

git 