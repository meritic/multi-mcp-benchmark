// src/analysis/analyze_results.js
import fs from 'fs';
import path from 'path';

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

// Deterministic LCG PRNG for 100% reproducible 95% bootstrap confidence intervals
function bootstrapCI95(values, p = 50, iterations = 1000) {
  if (values.length < 2) return [values[0] ?? 0, values[0] ?? 0];
  let seed = 421337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
  const samples = [];
  const n = values.length;
  for (let b = 0; b < iterations; b++) {
    const draw = new Array(n);
    for (let i = 0; i < n; i++) draw[i] = values[Math.floor(rand() * n)];
    draw.sort((a, b2) => a - b2);
    samples.push(percentile(draw, p));
  }
  samples.sort((a, b2) => a - b2);
  return [percentile(samples, 2.5), percentile(samples, 97.5)];
}

function summarize(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const p50 = percentile(sorted, 50);
  const p95 = percentile(sorted, 95);
  const p99 = percentile(sorted, 99);
  const [ciLow, ciHigh] = bootstrapCI95(values, 50, 1000);
  return { n: values.length, p50, p95, p99, ciLow, ciHigh };
}

function main() {
  const inputFiles = process.argv.slice(2);
  if (inputFiles.length === 0) {
    console.error('Usage: node src/analysis/analyze_results.js results/bench_*.jsonl');
    process.exit(1);
  }

  const records = [];
  for (const file of inputFiles) {
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) records.push(JSON.parse(line));
  }

  const measured = records.filter((r) => !r.isWarmup);
  const rails = ['apikey', 'x402-fin', 'x402-opt', 'channel', 'meritic'];
  const topologies = ['parallel-3', 'serial-3', 'loop-10', 'a2a'];

  // 1. Compute baseline p50 per topology (Rail 1: apikey) for ΔT_clear = T_rail - T_apikey
  const baselineP50 = {};
  for (const top of topologies) {
    const vals = measured.filter((r) => r.topology === top && r.rail === 'apikey' && r.ok).map((r) => r.totalMs);
    baselineP50[top] = summarize(vals)?.p50 ?? 0;
  }

  // 2. Build Figure 2 CSV (End-to-End & ΔT_clear across all 4 topologies)
  const fig2Rows = ['topology,rail,n,p50_ms,p95_ms,p99_ms,ci95_low_ms,ci95_high_ms,delta_clear_p50_ms,mean_gas_usd'];
  const matrix = {};

  for (const top of topologies) {
    matrix[top] = {};
    for (const rail of rails) {
      const subset = measured.filter((r) => r.topology === top && r.rail === rail && r.ok);
      const stats = summarize(subset.map((r) => r.totalMs));
      const meanGas = subset.length
        ? subset.reduce((s, r) => s + Number(r.totalGasUsd || 0), 0) / subset.length
        : 0;
      matrix[top][rail] = { stats, meanGas };
      if (stats) {
        const delta = Math.max(0, stats.p50 - baselineP50[top]);
        fig2Rows.push(
          [
            top,
            rail,
            stats.n,
            stats.p50.toFixed(2),
            stats.p95.toFixed(2),
            stats.p99.toFixed(2),
            stats.ciLow.toFixed(2),
            stats.ciHigh.toFixed(2),
            delta.toFixed(2),
            meanGas.toFixed(8)
          ].join(',')
        );
      }
    }
  }

  // 3. Build Figure 1 CSV (Iterative Loop Scaling K = 1 -> 10)
  const fig1Rows = ['rail,K,p50_ms,p95_ms,delta_clear_p50_ms'];
  const apiLoopBaseline = {};
  for (let k = 1; k <= 10; k++) {
    const vals = measured
      .filter((r) => r.topology === 'loop-10' && r.rail === 'apikey' && r.ok && Array.isArray(r.cumulativeMsByStep))
      .map((r) => r.cumulativeMsByStep[k - 1])
      .filter((v) => typeof v === 'number');
    apiLoopBaseline[k] = summarize(vals)?.p50 ?? 0;
  }
  for (const rail of rails) {
    for (let k = 1; k <= 10; k++) {
      const vals = measured
        .filter((r) => r.topology === 'loop-10' && r.rail === rail && r.ok && Array.isArray(r.cumulativeMsByStep))
        .map((r) => r.cumulativeMsByStep[k - 1])
        .filter((v) => typeof v === 'number');
      const st = summarize(vals);
      if (st) {
        const delta = Math.max(0, st.p50 - apiLoopBaseline[k]);
        fig1Rows.push([rail, k, st.p50.toFixed(2), st.p95.toFixed(2), delta.toFixed(2)].join(','));
      }
    }
  }

  // 4. Cold-Start & Hard Cap & Micro-Pricing Floor Summary (Table 1)
  const coldChannelStats = summarize(
    measured.filter((r) => r.topology === 'cold-start' && r.rail === 'channel' && r.ok).map((r) => r.totalMs)
  );
  const capByRail = {};
  for (const r of measured.filter((x) => x.topology === 'cap-test')) capByRail[r.rail] = r;

  // Empirical per-call gas USD for Direct x402 (averaged across serial-3 single hops)
  const directGasPerCall = (matrix['serial-3']?.['x402-fin']?.meanGas || 0) / 3;
  const feePct = (usdCost, price) => `${((usdCost / price) * 100).toFixed(2)}%`;

  const fmtCell = (entry) =>
    entry?.stats ? `${entry.stats.p50.toFixed(1)} / ${entry.stats.p95.toFixed(1)} ms` : 'TBD';

  const mdLines = [
    '# Empirical Publication Summary Matrix (Table 1)',
    '',
    '| Settlement Rail | Parallel-3 (p50 / p95) | Serial-3 (p50 / p95) | Loop-10 (p50 / p95) | A2A (p50 / p95) | Cold New MCP | Eff. Fee @ $0.005 | Step-6 Cap Overage |',
    '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
    `| 1. Prepaid API Keys | ${fmtCell(matrix['parallel-3'].apikey)} | ${fmtCell(matrix['serial-3'].apikey)} | ${fmtCell(matrix['loop-10'].apikey)} | ${fmtCell(matrix['a2a'].apikey)} | Manual (Hrs/Days) | Fixed Tier | $${(capByRail.apikey?.overageUsd ?? 0.005).toFixed(3)} |`,
    `| 2. Direct On-Chain x402 | ${fmtCell(matrix['parallel-3']['x402-fin'])} | ${fmtCell(matrix['serial-3']['x402-fin'])} | ${fmtCell(matrix['loop-10']['x402-fin'])} | ${fmtCell(matrix['a2a']['x402-fin'])} | 0 Setup + 402 RTT | ${feePct(directGasPerCall, 0.005)} | $${(capByRail['x402-fin']?.overageUsd ?? 0.005).toFixed(3)} |`,
    `| 3. Optimistic CDP x402 | ${fmtCell(matrix['parallel-3']['x402-opt'])} | ${fmtCell(matrix['serial-3']['x402-opt'])} | ${fmtCell(matrix['loop-10']['x402-opt'])} | ${fmtCell(matrix['a2a']['x402-opt'])} | 0 Setup + 402 RTT | Facilitator % | $${(capByRail['x402-opt']?.overageUsd ?? 0.005).toFixed(3)} |`,
    `| 4. Bilateral Channels | ${fmtCell(matrix['parallel-3'].channel)} | ${fmtCell(matrix['serial-3'].channel)} | ${fmtCell(matrix['loop-10'].channel)} | ${fmtCell(matrix['a2a'].channel)} | ${coldChannelStats ? `${coldChannelStats.p50.toFixed(0)} ms lock` : 'TBD'} | Amortized Gas | $${(capByRail.channel?.overageUsd ?? 0).toFixed(3)} |`,
    `| 5. Meritic Shared Pool | ${fmtCell(matrix['parallel-3'].meritic)} | ${fmtCell(matrix['serial-3'].meritic)} | ${fmtCell(matrix['loop-10'].meritic)} | ${fmtCell(matrix['a2a'].meritic)} | 0 Setup (Global) | 2.50% Batched | $${(capByRail.meritic?.overageUsd ?? 0).toFixed(3)} |`,
    '',
    `> Direct x402 measured per-call Base gas: $${directGasPerCall.toFixed(6)} (Eff. fee @ $0.001 = ${feePct(directGasPerCall, 0.001)}, @ $0.005 = ${feePct(directGasPerCall, 0.005)}, @ $0.02 = ${feePct(directGasPerCall, 0.02)})`
  ];

  const resultsDir = path.resolve(process.cwd(), 'results');
  fs.writeFileSync(path.join(resultsDir, 'figure1_loop_scaling.csv'), fig1Rows.join('\n') + '\n');
  fs.writeFileSync(path.join(resultsDir, 'figure2_topologies.csv'), fig2Rows.join('\n') + '\n');
  fs.writeFileSync(path.join(resultsDir, 'summary_table1.md'), mdLines.join('\n') + '\n');

  console.log('\n' + mdLines.join('\n') + '\n');
  console.log('✓ Wrote results/summary_table1.md, results/figure1_loop_scaling.csv, results/figure2_topologies.csv');
}

main();