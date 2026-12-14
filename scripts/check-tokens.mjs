// Read-only check that every token in src/config.js is the contract we think it is.
//   node scripts/check-tokens.mjs
import { createPublicClient, http, parseAbi } from 'viem';
import { CHAINS } from '../src/config.js';

const abi = parseAbi(['function symbol() view returns (string)', 'function decimals() view returns (uint8)']);
let bad = 0;
for (const [name, c] of Object.entries(CHAINS)) {
  const client = createPublicClient({ transport: http(process.env[`RPC_${name.toUpperCase().replace(/-/g, '_')}`] || c.rpc) });
  const chainId = await client.getChainId().catch((e) => `error: ${e.shortMessage || e.message}`);
  const idOk = chainId === c.id;
  if (!idOk) bad++;
  console.log(`${name} (expect ${c.id}): chainId ${chainId} ${idOk ? 'ok' : 'MISMATCH'}`);
  for (const [cur, t] of Object.entries(c.tokens)) {
    try {
      const [symbol, decimals] = await Promise.all([
        client.readContract({ address: t.address, abi, functionName: 'symbol' }),
        client.readContract({ address: t.address, abi, functionName: 'decimals' }),
      ]);
      const ok = decimals === t.decimals && symbol.toUpperCase().includes(cur.toUpperCase());
      if (!ok) bad++;
      console.log(`  ${cur.padEnd(5)} ${t.address} symbol=${symbol} decimals=${decimals} ${ok ? 'ok' : 'MISMATCH'}`);
    } catch (e) {
      bad++;
      console.log(`  ${cur.padEnd(5)} ${t.address} ERROR ${e.shortMessage || e.message}`);
    }
  }
}
process.exit(bad ? 1 : 0);
