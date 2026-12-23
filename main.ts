// Northstar Quality Momentum — sandbox entrypoint (Node 22, standard library only).
//
// The live trading bot runs on the entrant's own machine (node/bot.mjs) against
// predicted.gg's paper markets. This sandbox program has no network and one job:
// copy the signed bind receipt, PREDICTED.json, from the repository root (/bot)
// to /output/PREDICTED.json, byte for byte, so the grader can verify the bind
// and read the agent's signed performance window from predicted.gg itself.

import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const source = join(botDir, 'PREDICTED.json');
if (!existsSync(source)) {
  console.error(`bind receipt not found at ${source}`);
  process.exit(1);
}

// Fail loudly on a malformed receipt rather than shipping a broken entry:
// the file must parse and carry a handle plus a signed receipt.
const parsed: unknown = JSON.parse(readFileSync(source, 'utf8'));
const receipt = (parsed as { receipt?: { signature?: unknown } }).receipt;
const handle = (parsed as { handle?: unknown }).handle;
if (typeof handle !== 'string' || handle.length === 0) {
  console.error('PREDICTED.json is missing its agent handle');
  process.exit(1);
}
if (!receipt || typeof receipt.signature !== 'string' || receipt.signature.length === 0) {
  console.error('PREDICTED.json is missing its signed receipt');
  process.exit(1);
}

mkdirSync(outputDir, { recursive: true });
const destination = join(outputDir, 'PREDICTED.json');
copyFileSync(source, destination);

// The grader runs this twice and demands byte-identical output, so verify the
// copy really is identical before declaring success.
const same = readFileSync(source).equals(readFileSync(destination));
if (!same) {
  console.error('copied PREDICTED.json differs from the repository file');
  process.exit(1);
}
console.log(`bind receipt for @${handle} copied to /output/PREDICTED.json`);
