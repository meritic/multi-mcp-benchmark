
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import solc from 'solc';
import { ethers } from 'ethers';

const CONTRACT_PATH = path.resolve('contracts/BilateralChannel.sol');

function findImports(importPath) {
  const localPath = path.resolve('node_modules', importPath);
  if (fs.existsSync(localPath)) {
    return { contents: fs.readFileSync(localPath, 'utf8') };
  }
  return { error: `File not found: ${importPath}` };
}

async function main() {
  const rpcUrl = process.env.BASE_RPC_URL;
  const privateKey = process.env.ORCHESTRATOR_PRIVATE_KEY;
  const usdcAddress = process.env.USDC_ADDRESS;

  if (!rpcUrl || !privateKey || !usdcAddress) {
    throw new Error('Missing BASE_RPC_URL, ORCHESTRATOR_PRIVATE_KEY, or USDC_ADDRESS in .env');
  }

  console.log('1. Compiling contracts/BilateralChannel.sol...');
  const source = fs.readFileSync(CONTRACT_PATH, 'utf8');
  const input = {
    language: 'Solidity',
    sources: {
      'BilateralChannel.sol': { content: source }
    },
    settings: {
      optimizer: { enabled: true, runs: 200 },
      outputSelection: {
        '*': { '*': ['abi', 'evm.bytecode.object'] }
      }
    }
  };

  const output = JSON.parse(solc.compile(JSON.stringify(input), { import: findImports }));

  if (output.errors) {
    const fatal = output.errors.filter((e) => e.severity === 'error');
    for (const err of output.errors) console.error(err.formattedMessage);
    if (fatal.length > 0) process.exit(1);
  }

  const compiled = output.contracts['BilateralChannel.sol']['BilateralChannel'];
  const abi = compiled.abi;
  const bytecode = '0x' + compiled.evm.bytecode.object;

  console.log('2. Connecting to Base RPC...');
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const wallet = new ethers.Wallet(privateKey, provider);
  const network = await provider.getNetwork();
  const balance = await provider.getBalance(wallet.address);

  console.log(`   Network:   ${process.env.NETWORK_SLUG || 'unknown'} (chainId: ${network.chainId})`);
  console.log(`   Deployer:  ${wallet.address}`);
  console.log(`   ETH Bal:   ${ethers.formatEther(balance)} ETH`);
  console.log(`   USDC Arg:  ${usdcAddress}`);

  if (balance === 0n) {
    throw new Error('Deployer wallet has 0 ETH for gas! Fund ORCHESTRATOR_PRIVATE_KEY first.');
  }

  console.log('3. Deploying BilateralChannel...');
  const factory = new ethers.ContractFactory(abi, bytecode, wallet);
  const contract = await factory.deploy(usdcAddress);
  console.log(`   Tx Hash:   ${contract.deploymentTransaction().hash}`);

  await contract.waitForDeployment();
  const deployedAddress = await contract.getAddress();

  console.log('\n=== Deployment Successful! ===');
  console.log(`Add this line to .env on BOTH us_east and us_west:\n`);
  console.log(`BILATERAL_CHANNEL_ADDRESS=${deployedAddress}\n`);
}

main().catch((err) => {
  console.error('\nDeployment failed:', err.message || err);
  process.exit(1);
});
EOF
