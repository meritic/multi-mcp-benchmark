#!/bin/bash
set -e

echo "=== 1. Updating System Packages & Installing Build Tools ==="
sudo apt-get update -y
sudo apt-get install -y curl git build-essential ca-certificates gnupg jq

echo "=== 2. Installing Node.js 22 LTS & npm (via NodeSource) ==="
if ! command -v node &> /dev/null || [[ $(node -v | cut -d. -f1 | tr -d 'v') -lt 18 ]]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
else
  echo "Node.js already installed: $(node -v)"
fi

echo "=== 3. Installing PM2 Globally ==="
sudo npm install -g pm2

echo "=== 4. Installing Foundry (forge/cast) for Deploying BilateralChannel.sol ==="
# Installs Foundry into /usr/local/bin so both 'joseph' and 'benchmark' users can access it
if ! command -v forge &> /dev/null; then
  curl -L https://foundry.paradigm.xyz| FOUNDRY_DIR=/tmp/foundry bash
  /tmp/foundry/bin/foundryup
  sudo mv /tmp/foundry/bin/forge /tmp/foundry/bin/cast /tmp/foundry/bin/anvil /tmp/foundry/bin/chisel /usr/local/bin/
  rm -rf /tmp/foundry
else
  echo "Foundry already installed: $(forge --version)"
fi

echo "=== 5. Cloning Repository into /home/benchmark & Installing Node Dependencies ==="
sudo -u benchmark bash << 'EOF'
set -e
cd /home/benchmark
if [ ! -d "multi-mcp-benchmark" ]; then
  git clone https://github.com/meritic/multi-mcp-benchmark.git
fi
cd multi-mcp-benchmark

# Installs ethers, express, undici, dotenv from package.json
npm install

# Install OpenZeppelin contracts (required for BilateralChannel.sol) & solc if deploying via Node/Foundry
npm install --save-dev @openzeppelin/contracts solc

# Create remappings.txt so Foundry resolves @openzeppelin imports
echo "@openzeppelin/=node_modules/@openzeppelin/" > remappings.txt
EOF

# Ensure group permissions remain intact for scp
sudo chmod -R g+rwX /home/benchmark/multi-mcp-benchmark

echo "=== Installation Complete! ==="
echo "Node: $(node -v) | npm: $(npm -v) | PM2: $(pm2 -v) | Forge: $(forge --version)"





