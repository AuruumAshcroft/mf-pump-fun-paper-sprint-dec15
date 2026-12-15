// Entry point: Pump.fun six-hour paper sprint, December 15 build (v3).
//
// Startup sequence is deliberately boring: sanity-check the parameter set
// first so a malformed configuration dies immediately instead of halfway
// through a replay, then hand the strategy object to the vendored SDK
// shim, which speaks the stdin/stdout protocol with the grader harness.
// Trading is paper-only throughout — fills come from the house replay
// scorer working over recorded bonding-curve history. There is no wallet
// attached and nothing here touches the network.
//
// The grader launches this file directly with `node main.ts`; Node 22+
// strips the TypeScript types natively, so no build step or third-party
// dependency is involved.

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
