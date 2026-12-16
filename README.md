# Multi-MCP Settlement & Clearing Benchmark

Empirical benchmark measuring clearing latency, gas overhead, and spend-cap enforcement across **5 settlement architectures** and **4 multi-agent orchestration topologies** on Base.

## Overview

As AI agents orchestrate multi-hop workflows across external Model Context Protocol (MCP) tools and Agent-to-Agent (A2A) sub-agents, payment and authorization rails become the primary latency and reliability bottleneck. This benchmark evaluates five distinct settlement rails across a distributed multi-region GCP topology (`us-east` Orchestrator → `us-central` Clearing Edge → `us-west` Vendor MCP Fleet):

1. **`apikey` (Baseline):** Prepaid vendor API keys verified via constant-time HMAC/string comparison.
2. **`x402-fin` (Direct On-Chain x402):** HTTP `402` challenge-response with EIP-3009 `transferWithAuthorization` settled synchronously on Base L2 (1-block finality).
3. **`x402-opt` (Optimistic Facilitator x402):** Synchronous off-chain verification round-trip via an x402 facilitator paired with asynchronous fire-and-forget on-chain settlement.
4. **`channel` (Bilateral Escrow Channel):** On-chain USDC escrow lock (`BilateralChannel.sol`) followed by sub-millisecond local EIP-712 cumulative voucher verification.
5. **`meritic` (Edge Balance Gate):** Pre-cleared cryptographic session/split proofs (`X-Meritic-Proof`) verified locally in `<1 ms` via HMAC-SHA256.

---

## Orchestration Topologies

Each settlement rail is tested against four real-world multi-MCP execution patterns (with a deterministic `15 ms` mock tool execution delay):

| Topology | Pattern | Workflow Description |
| :--- | :--- | :--- |
| **`parallel-3` / `parallel-5`** | Parallel Fan-Out | Concurrent calls across 3 (`FURN`, `PRCL`, `SPAT`) or 5 (`+MTGR`, `+RYLD`) data MCPs. |
| **`serial-3`** | Sequential Chaining | Dependent pipeline (`ADDR` → `ZONE` → `LIEN`) where each step feeds into the next. |
| **`loop-10`** | Iterative Reasoning Loop | 10 dynamic alternating hops (`OPTV` ↔ `SECF`) simulating agentic market research. |
| **`a2a`** | Delegated Sub-Agent Handoff | Orchestrator delegates to an Underwriting Sub-Agent (`UNDW`), which fans out to 2 private MCPs (`MTGR`, `RYLD`). |

Additionally, the suite runs two standalone pillar benchmarks:
* **Cold-Start Discovery (`cold-start`):** Measures on-chain `approve` + `openChannel` confirmation latency vs. zero-setup rails.
* **Hard Spend-Cap Enforcement (`cap-test`):** Tests exact budget enforcement (`$0.005` cap across a `10 × $0.001` loop, expecting a deterministic halt at Step 6 with `$0.00` overage).

---

## Repository Structure

```text
├── contracts/
│   └── BilateralChannel.sol        # EIP-712 USDC payment channel escrow contract
├── src/
│   ├── fleet/
│   │   └── mcp_fleet_server.js     # Express server hosting 10 Data MCPs + 1 A2A Sub-Agent across 5 rails
│   ├── orchestrator/
│   │   └── topologies.js           # Client adapters & 4 orchestration topology runners
│   ├── runner/
│   │   └── benchmark_runner.js     # Round-robin interleaved benchmark harness & JSONL logger
│   ├── settlement/
│   │   └── rails.js                # Server verification gates & client settlement adapters
│   └── analysis/
│       └── analyze_results.js      # Statistical aggregation & latency percentile analyzer
└── package.json
```

---

## Prerequisites

* **Node.js** `v18+` (ES Modules enabled)
* **Base L2 RPC Endpoint** (Base Sepolia `84532` or Base Mainnet `8453`)
* **Deployed Contracts:** ERC-20 USDC contract and `BilateralChannel.sol`
* **Funded Wallets (for `x402-fin`, `x402-opt`, and `channel`):**
  * `ORCHESTRATOR_PRIVATE_KEY`: Funded with Base ETH (gas) and USDC (payments/channel deposits).
  * `RELAYER_PRIVATE_KEY`: Funded with Base ETH to submit `transferWithAuthorization` transactions.
  * `SUBAGENT_PRIVATE_KEY`: Funded with Base ETH and USDC for Topology 4 (`a2a`) downstream MCP payments.

---

## Installation & Distributed Setup

```bash
git clone https://github.com
cd multi-mcp-benchmark
npm install
```

### 1. Vendor MCP Fleet (`us-west`)
Configure `.env` with `FLEET_PORT=8080`, contract addresses, `RELAYER_PRIVATE_KEY`, `SUBAGENT_PRIVATE_KEY`, and `MERITIC_PROOF_SECRET`, then start the fleet server:

```bash
npm run fleet
```

### 2. Orchestrator Runner (`us-east`)
Configure `.env` pointing `FLEET_BASE_URL` to the West VM and `MERITIC_EDGE_URL` to the Central Edge VM, along with `ORCHESTRATOR_PRIVATE_KEY` and `MERITIC_API_KEY`.

Verify connectivity before starting a run:
```bash
curl -s http://<FLEET_HOST>:8080/health
```

---

## Running Benchmarks

Use the built-in npm scripts to execute interleaved runs across different network congestion windows:

```bash
# Quick smoke test (2 warmup + 5 measured runs)
npm run bench:dry

# Full benchmark runs (10 warmup + 100 measured runs per topology/rail)
npm run bench:open       # Window: us_open
npm run bench:midday     # Window: us_midday
npm run bench:overnight  # Window: overnight_utc
```

### Custom CLI Flags
You can invoke `benchmark_runner.js` directly to isolate specific rails or topologies:
```bash
node src/runner/benchmark_runner.js \
  --runs 50 \
  --warmup 5 \
  --cold-runs 10 \
  --spacing 500 \
  --window custom_test \
  --rails apikey,x402-fin,x402-opt,channel,meritic \
  --topologies parallel-3,serial-3,loop-10,a2a
```

### Analyzing Results
Raw telemetry is streamed to `results/bench_<window>_<timestamp>.jsonl`. Generate summary metrics with:
```bash
npm run analyze results/bench_<window>_<timestamp>.jsonl
```

---

## License

This project is licensed under the [MIT License](LICENSE).
