// Entrypoint for the Pump.fun 6H Paper Sprint bot. Dec 15 edition.
// Authored fresh for this sprint's kit and replay window.
//
// Validates the strategy parameters up front (a bad parameter set should
// fail loudly before the first batch, not mid-replay), then wires the
// strategy into the vendored SDK shim, which owns the stdin/stdout wire
// protocol. Paper SOL only: every order is filled by the house replay
// scorer against recorded bonding-curve data. No wallet, no network.
//
// Run by the grader as `node main.ts` (Node 22+, TypeScript stripped
// natively, no dependencies, no build step).

import { runBot } from './vendor/makefun-bot.ts';
import { PARAMS, Strategy, validateParams } from './strategy.ts';

const problems = validateParams(PARAMS);
if (problems.length > 0) {
  console.error(`invalid strategy parameters: ${problems.join('; ')}`);
  process.exit(1);
}

const strategy = new Strategy(PARAMS);

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
