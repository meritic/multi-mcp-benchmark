// src/runner/benchmark_runner.js
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import {
  createOrchestratorContext,
  runParallelFanOut,
  runSequentialChain,
  runIterativeLoop,
  runDelegatedA2A,
  runHardCapTest
} from '../orchestrator/topologies.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseCliArgs() {
  const argv = process.argv.slice(2);
  const get = (flag, fallback) => {
    const idx = argv.indexOf(flag);
    return idx !== -1 && argv[idx + 1] ? argv[idx + 1] : fallback;
  };
  return {
    runs: Number(get('--runs', 100)),
    warmup: Number(get('--warmup', 10)),
    coldRuns: Number(get('--cold-runs', 20)),
    spacingMs: Number(get('--spacing', 500)),
    window: get('--window', 'us_open'),
    rails: get('--rails', 'apikey,x402-fin,x402-opt,channel,meritic').split(',').map((s) => s.trim()).filter(Boolean),
    topologies: get('--topologies', 'parallel-3,serial-3,loop-10,a2a').split(',').map((s) => s.trim()).filter(Boolean)
  };
}

async function executeTopology(topology, rail, ctx) {
  if (topology === 'parallel-3') return await runParallelFanOut(rail, ctx, 3);
  if (topology === 'parallel-5') return await runParallelFanOut(rail, ctx, 5);
  if (topology === 'serial-3') return await runSequentialChain(rail, ctx);
  if (topology === 'loop-10') return await runIterativeLoop(rail, ctx, 10);
  if (topology === 'a2a') return await runDelegatedA2A(rail, ctx);
  throw new Error(`Unknown topology: ${topology}`);
}



async function main() {
  const cfg = parseCliArgs();
  const resultsDir = path.resolve(process.cwd(), 'results');
  fs.mkdirSync(resultsDir, { recursive: true });

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const outFile = path.join(resultsDir, `bench_${cfg.window}_${ts}.jsonl`);
  const appendRecord = (obj) => {
    fs.appendFileSync(outFile, JSON.stringify({ timestamp: new Date().toISOString(), window: cfg.window, ...obj }) + '\n');
  };

  console.log(`\n=== MERITIC MULTI-MCP BENCHMARK ===`);
  console.log(`Window: ${cfg.window} | Warmup: ${cfg.warmup} | Measured: ${cfg.runs} | Spacing: ${cfg.spacingMs}ms`);
  console.log(`Rails: ${cfg.rails.join(', ')} | Topologies: ${cfg.topologies.join(', ')}`);
  console.log(`Output JSONL: ${outFile}\n`);

  const ctx = createOrchestratorContext();

  // Pre-open warm channels for Rail 4 BEFORE warm topology benchmark (cold-start is measured separately below)
  if (cfg.rails.includes('channel')) {
    console.log('[Setup] Pre-opening warm Bilateral Channels for measured warm runs...');
    for (const code of ['FURN', 'PRCL', 'SPAT', 'ADDR', 'ZONE', 'LIEN', 'OPTV', 'SECF', 'UNDW']) {
      try {
        await ctx.channelClient.openChannelOnChain(code, 0.25);
      } catch (err) {
        console.warn(`[Setup] Channel pre-open warning for ${code}: ${err.message}`);
      }
    }
  }

  // 1. Round-Robin Interleaved Topology Benchmark
  const totalRounds = cfg.warmup + cfg.runs;
  
  for (const topology of cfg.topologies) {
    console.log(`\n--- Topology: ${topology} (${cfg.warmup} warmup + ${cfg.runs} measured rounds) ---`);
    for (let round = 0; round < totalRounds; round++) {
      const isWarmup = round < cfg.warmup;
	  
	  // Rotate rail execution order each round (Latin-square style) to eliminate sequence bias
	  const offset = round % cfg.rails.length;
	  const orderedRails = [...cfg.rails.slice(offset), ...cfg.rails.slice(0, offset)];
	  for (const rail of orderedRails) {
        try {
          const result = await executeTopology(topology, rail, ctx);
          appendRecord({ round, isWarmup, ...result });
          if ((round + 1) % 10 === 0 || round === 0) {
            console.log(
              `[${topology}] round ${round + 1}/${totalRounds}${isWarmup ? ' (warmup)' : ''} | ${rail.padEnd(8)} | ok=${result.ok} | ${result.totalMs?.toFixed(1)} ms`
            );
          }
        } catch (err) {
          appendRecord({ round, isWarmup, topology, rail, ok: false, error: err.message });
          console.error(`[${topology}] round ${round + 1} | ${rail} ERROR: ${err.message}`);
        }
        await sleep(cfg.spacingMs);
      }
    }
  }

  // 2. Cold-Start Discovery Benchmark (n=20 fresh channel locks vs. zero-setup rails)
  if (cfg.coldRuns > 0 && cfg.rails.includes('channel')) {
    console.log(`\n--- Cold-Start Discovery Benchmark (n=${cfg.coldRuns} fresh channel opens) ---`);
    for (let i = 0; i < cfg.coldRuns; i++) {
      try {
        const opened = await ctx.channelClient.openChannelOnChain(`COLD_${i}`, 0.5);
        appendRecord({
          topology: 'cold-start',
          rail: 'channel',
          isWarmup: false,
          ok: true,
          totalMs: opened.coldStartLockMs,
          totalGasUsd: opened.gasUsd,
          txHash: opened.txHash
        });
        console.log(`[cold-start] ${i + 1}/${cfg.coldRuns} | channel lock = ${opened.coldStartLockMs.toFixed(1)} ms`);
      } catch (err) {
        appendRecord({ topology: 'cold-start', rail: 'channel', isWarmup: false, ok: false, error: err.message });
      }
      await sleep(cfg.spacingMs);
    }
  }

  // 3. Hard Spend-Cap Cutoff Verification ($0.005 cap on 10-step $0.001 loop)
  console.log(`\n--- Metric Pillar 04: Hard Spend-Cap Cutoff Test ($0.005 budget) ---`);
  for (const rail of cfg.rails) {
    try {
      const capRes = await runHardCapTest(rail, ctx);
      appendRecord({ isWarmup: false, ...capRes });
      console.log(`[cap-test] ${rail.padEnd(8)} | haltStep=${capRes.haltStep ?? 'NONE'} | spent=$${capRes.totalSpentUsd} | overage=$${capRes.overageUsd}`);
    } catch (err) {
      appendRecord({ topology: 'cap-test', rail, isWarmup: false, ok: false, error: err.message });
    }
  }

  console.log(`\n✓ Benchmark complete! Run: node src/analysis/analyze_results.js ${outFile}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});