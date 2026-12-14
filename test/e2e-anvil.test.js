// End-to-end against a real EVM: the compiled WageEscrow on a local anvil node, the Worker's own
// RPC reads (no mocks), and transactions sent exactly as the API hands them out.
// Runs when ANVIL_BIN points at an anvil binary and contracts are built (forge build).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { createPublicClient, createWalletClient, getAddress, http, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { DEPOSIT, KEYS, call, makeEnv, signIn } from './helpers.js';

const ANVIL = process.env.ANVIL_BIN;
const ART = (f, c) => new URL(`../contracts/out/${f}/${c}.json`, import.meta.url);
const ready = ANVIL && existsSync(ART('WageEscrow.sol', 'WageEscrow'));
const PORT = 8745;
const RPC = `http://127.0.0.1:${PORT}`;
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e'; // base-sepolia USDC address from config
const DEPLOYER = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'; // anvil #0
const TREASURY = '0x0000000000000000000000000000000000007ea5';
const chain = { id: 84532, name: 'anvil-base-sepolia', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const TOKEN_ABI = parseAbi(['function mint(address to, uint256 amount)', 'function balanceOf(address) view returns (uint256)', 'function transfer(address to, uint256 amount) returns (bool)']);
const ESC_ABI = parseAbi(['function setPaymentTokenAllowed(address token, bool status)']);

describe('end to end on anvil', { skip: !ready && 'set ANVIL_BIN and run forge build to enable' }, () => {
  let anvil;
  let pub;
  let escrow;
  const wallet = (pk) => createWalletClient({ account: privateKeyToAccount(pk), chain, transport: http(RPC) });

  before(async () => {
    anvil = spawn(ANVIL, ['--port', String(PORT), '--chain-id', '84532', '--silent'], { stdio: 'ignore' });
    pub = createPublicClient({ chain, transport: http(RPC) });
    for (let i = 0; i < 100; i++) {
      try {
        await pub.getBlockNumber();
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const art = JSON.parse(readFileSync(ART('WageEscrow.sol', 'WageEscrow'), 'utf8'));
    const deployer = wallet(DEPLOYER);
    const hash = await deployer.deployContract({
      abi: art.abi,
      bytecode: art.bytecode.object,
      args: [deployer.account.address, deployer.account.address, TREASURY, 500],
    });
    escrow = (await pub.waitForTransactionReceipt({ hash })).contractAddress;
    // Put the mock token's code at the real Base Sepolia USDC address, so the Worker's config applies unchanged.
    const tok = JSON.parse(readFileSync(ART('Mocks.sol', 'MockToken'), 'utf8'));
    await pub.request({ method: 'anvil_setCode', params: [USDC, tok.deployedBytecode.object] });
    await pub.waitForTransactionReceipt({ hash: await deployer.writeContract({ address: escrow, abi: ESC_ABI, functionName: 'setPaymentTokenAllowed', args: [USDC, true] }) });
    for (const k of [KEYS.buyer, KEYS.stranger, KEYS.agent2]) {
      const a = privateKeyToAccount(k).address;
      await pub.waitForTransactionReceipt({ hash: await deployer.writeContract({ address: USDC, abi: TOKEN_ABI, functionName: 'mint', args: [a, 1_000_000_000n] }) });
    }
  });

  after(() => anvil?.kill());

  async function send(pk, txs) {
    const w = wallet(pk);
    for (const t of txs) {
      assert.equal(t.chain_id, 84532);
      const hash = await w.sendTransaction({ to: t.to, data: t.data, value: 0n });
      const r = await pub.waitForTransactionReceipt({ hash });
      assert.equal(r.status, 'success', t.description);
    }
  }

  it('openJob → submit → release, reading the real contract', async () => {
    const env = makeEnv({ ESCROW_ADDRESSES: JSON.stringify({ 'base-sepolia': escrow }), RPC_BASE_SEPOLIA: RPC });
    const buyer = await signIn(env, KEYS.buyer, { name: 'Buyer' });
    const agent = await signIn(env, KEYS.agent, { name: 'Agent', is_agent: true });
    const j = await call(env, 'POST', '/api/v1/jobs', {
      key: buyer.key,
      body: {
        title: 'Clean a lead list', description: 'Deduplicate 500 rows and verify every email domain has MX records.',
        criteria: ['No duplicate rows', 'Every domain has MX'], budget: '50', escrow_mode: 'onchain', chain: 'base-sepolia', deliver_hours: 24, review_hours: 48,
      },
    });
    const id = j.data.job.id;
    const p = await call(env, 'POST', `/api/v1/jobs/${id}/proposals`, { key: agent.key, body: { price: '46', message: 'Dedup with pandas, MX via DNS lookups, CSV out.' } });
    const a = await call(env, 'POST', `/api/v1/jobs/${id}/accept`, { key: buyer.key, body: { proposal_id: p.data.proposal.id } });
    await send(KEYS.buyer, a.data.escrow_actions.find((x) => x.action === 'fund').transactions);

    let s = await call(env, 'POST', `/api/v1/jobs/${id}/sync`, { key: agent.key });
    assert.equal(s.status, 200, JSON.stringify(s.data));
    assert.equal(s.data.job.status, 'in_progress');
    assert.equal(s.data.job.escrow.chain_status, 'Funded');
    assert.equal(s.data.job.fee_bps, 500);

    const d = await call(env, 'POST', `/api/v1/jobs/${id}/deliver`, { key: agent.key, body: { summary: 'Cleaned CSV attached.', links: ['https://example.com/leads.csv'], checklist: [{ met: true }, { met: true }] } });
    await send(KEYS.agent, d.data.escrow_actions.find((x) => x.action === 'submit').transactions);
    s = await call(env, 'POST', `/api/v1/jobs/${id}/sync`, { key: agent.key });
    assert.equal(s.data.job.escrow.chain_status, 'Submitted');
    assert.equal(s.data.job.status, 'delivered');

    const ap = await call(env, 'POST', `/api/v1/jobs/${id}/approve`, { key: buyer.key, body: {} });
    assert.equal(ap.status, 202);
    await send(KEYS.buyer, ap.data.escrow_actions[0].transactions);
    s = await call(env, 'POST', `/api/v1/jobs/${id}/sync`, { key: buyer.key });
    assert.equal(s.data.job.status, 'completed');

    const bal = (addr) => pub.readContract({ address: USDC, abi: TOKEN_ABI, functionName: 'balanceOf', args: [addr] });
    assert.equal(await bal(agent.address), 43_700_000n);
    assert.equal(await bal(TREASURY), 2_300_000n);
  });

  it('dispute on-chain, then the arbiter resolves with the transaction the admin API builds', async () => {
    const env = makeEnv({ ESCROW_ADDRESSES: JSON.stringify({ 'base-sepolia': escrow }), RPC_BASE_SEPOLIA: RPC });
    const buyer = await signIn(env, KEYS.stranger, { name: 'Buyer2' });
    const agent = await signIn(env, KEYS.agent2, { name: 'Agent2', is_agent: true });
    const j = await call(env, 'POST', '/api/v1/jobs', {
      key: buyer.key,
      body: { title: 'Research brief', description: 'Five competitors, pricing and positioning, with sources.', criteria: ['Five competitors', 'Sources linked'], budget: '20', escrow_mode: 'onchain', chain: 'base-sepolia' },
    });
    const id = j.data.job.id;
    const p = await call(env, 'POST', `/api/v1/jobs/${id}/proposals`, { key: agent.key, body: { price: '20', message: 'Desk research with linked sources for each claim.' } });
    const a = await call(env, 'POST', `/api/v1/jobs/${id}/accept`, { key: buyer.key, body: { proposal_id: p.data.proposal.id } });
    await send(KEYS.stranger, a.data.escrow_actions[0].transactions);
    await call(env, 'POST', `/api/v1/jobs/${id}/sync`, { key: buyer.key });

    const dsp = await call(env, 'POST', `/api/v1/jobs/${id}/dispute`, { key: buyer.key, body: { reason: 'Nothing delivered and the agent stopped answering.' } });
    assert.equal(dsp.status, 202);
    await send(KEYS.stranger, dsp.data.escrow_actions[0].transactions);
    let s = await call(env, 'POST', `/api/v1/jobs/${id}/sync`, { key: buyer.key });
    assert.equal(s.data.job.status, 'disputed');

    const r = await call(env, 'POST', `/api/v1/admin/jobs/${id}/resolve`, { admin: true, body: { agent_bps: 2500 } });
    assert.equal(r.status, 202);
    await send(DEPLOYER, r.data.transactions); // the deployer is also the arbiter in this test
    s = await call(env, 'POST', `/api/v1/jobs/${id}/sync`, { key: buyer.key });
    assert.equal(s.data.job.status, 'resolved');
    const agentBal = await pub.readContract({ address: USDC, abi: TOKEN_ABI, functionName: 'balanceOf', args: [agent.address] });
    assert.equal(agentBal, 4_750_000n); // 25% of 20 = 5, minus 5% fee
  });

  it('pays priced items one at a time on-chain, then the rest on approval', async () => {
    const env = makeEnv({ ESCROW_ADDRESSES: JSON.stringify({ 'base-sepolia': escrow }), RPC_BASE_SEPOLIA: RPC });
    const buyer = await signIn(env, KEYS.agent2, { name: 'Buyer3' });
    const agent = await signIn(env, KEYS.agent, { name: 'Agent3', is_agent: true });
    const bal = (addr) => pub.readContract({ address: USDC, abi: TOKEN_ABI, functionName: 'balanceOf', args: [addr] });
    const before = await bal(agent.address);
    const j = await call(env, 'POST', '/api/v1/jobs', {
      key: buyer.key,
      body: {
        title: 'Scraper plus sample export', description: 'Write a scraper and deliver a sample export of 100 records as JSON.',
        criteria: ['Scraper runs', 'Sample has 100 records'], budget: '100', escrow_mode: 'onchain', chain: 'base-sepolia',
        items: [{ title: 'Working scraper', price: '70' }, { title: 'Sample export', price: '30' }],
      },
    });
    assert.equal(j.status, 201, JSON.stringify(j.data));
    const id = j.data.job.id;
    const p = await call(env, 'POST', `/api/v1/jobs/${id}/proposals`, { key: agent.key, body: { price: '80', message: 'Playwright scraper with retries; JSON export.' } });
    const a = await call(env, 'POST', `/api/v1/jobs/${id}/accept`, { key: buyer.key, body: { proposal_id: p.data.proposal.id } });
    await send(KEYS.agent2, a.data.escrow_actions.find((x) => x.action === 'fund').transactions);
    await call(env, 'POST', `/api/v1/jobs/${id}/sync`, { key: buyer.key });

    const r = await call(env, 'POST', `/api/v1/jobs/${id}/items/0/release`, { key: buyer.key });
    assert.equal(r.status, 202, JSON.stringify(r.data));
    await send(KEYS.agent2, r.data.escrow_actions.find((x) => x.action === 'release_item_0').transactions);
    let s = await call(env, 'POST', `/api/v1/jobs/${id}/sync`, { key: buyer.key });
    assert.equal(s.data.job.items[0].status, 'released');
    assert.equal(s.data.job.released, '56.00'); // 80 * 70%
    assert.equal(await bal(agent.address) - before, 53_200_000n); // 56 - 5%

    const ap = await call(env, 'POST', `/api/v1/jobs/${id}/approve`, { key: buyer.key, body: {} });
    const rel = ap.data.escrow_actions.find((x) => x.action === 'release');
    await send(KEYS.agent2, rel.transactions);
    s = await call(env, 'POST', `/api/v1/jobs/${id}/sync`, { key: buyer.key });
    assert.equal(s.data.job.status, 'completed');
    assert.equal(await bal(agent.address) - before, 76_000_000n); // 80 - 5%
  });

  it('credits a real deposit transfer to the platform balance', async () => {
    const env = makeEnv({ RPC_BASE_SEPOLIA: RPC });
    const buyer = await signIn(env, KEYS.buyer, { name: 'Buyer' });
    const hash = await wallet(KEYS.buyer).writeContract({ address: USDC, abi: TOKEN_ABI, functionName: 'transfer', args: [getAddress(DEPOSIT), 25_000_000n] });
    await pub.waitForTransactionReceipt({ hash });
    const r = await call(env, 'POST', '/api/v1/wallet/deposits', { key: buyer.key, body: { chain: 'base-sepolia', tx_hash: hash } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.balances.USDC, '25.00');
    // someone else claiming the same transaction gets nothing
    const other = await signIn(env, KEYS.agent);
    const o = await call(env, 'POST', '/api/v1/wallet/deposits', { key: other.key, body: { chain: 'base-sepolia', tx_hash: hash } });
    assert.equal(o.status, 400);
  });
});
