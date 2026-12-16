// Offline protocol tests: spawn `node main.ts`, feed a synthetic hello +
// batches, and check one reply per batch, order caps, and byte-identical
// replies across two runs (determinism).
import { spawn } from 'node:child_process';
import assert from 'node:assert';

const MINT = 'So11111111111111111111111111111111111111112';
const USER = '11111111111111111111111111111111';

function hello() {
  return {
    type: 'hello',
    protocol: 'agent-fun/replay/v2',
    seed: '42',
    universe: {
      program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
      quote: 'SOL',
      mayhem: 'excluded',
      exclude_cashback: true,
      sample: { hash: 'sha256', modulus: 16, residue: 15 },
    },
    capital: { lamports: '10000000000' },
    caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
    latency_slots: 2,
    fees: {
      protocol_bps_fallback: 95,
      creator_bps_fallback: 30,
      base_fee_lamports: '5000',
      priority_fee_lamports: '100000',
      failed_tx_bps: 200,
    },
  };
}

function trade(slot, ts, i, realSol) {
  const vq = BigInt(Math.round((30 + realSol) * 1e9));
  return {
    event: 'TradeEvent',
    slot,
    signature: `sig${slot}-${i}`,
    block_time: ts,
    chain_seq: i,
    mint: MINT,
    sol_amount: '200000000',
    token_amount: '1000000000',
    is_buy: i % 5 !== 4,
    user: USER,
    timestamp: String(ts),
    virtual_sol_reserves: vq.toString(),
    virtual_token_reserves: '900000000000000',
    real_sol_reserves: BigInt(Math.round(realSol * 1e9)).toString(),
    real_token_reserves: '700000000000000',
    fee_recipient: USER,
    fee_basis_points: '95',
    fee: '0',
    creator: USER,
    creator_fee_basis_points: '30',
    creator_fee: '0',
    track_volume: false,
    total_unclaimed_tokens: '0',
    total_claimed_tokens: '0',
    current_sol_volume: '0',
    last_update_timestamp: String(ts),
    ix_name: 'buy',
    mayhem_mode: false,
    cashback_fee_basis_points: '0',
    cashback: '0',
    buyback_fee_basis_points: '0',
    buyback_fee: '0',
    shareholders: [],
    quote_mint: USER,
    quote_amount: '200000000',
    virtual_quote_reserves: vq.toString(),
    real_quote_reserves: BigInt(Math.round(realSol * 1e9)).toString(),
    holder_rewards_bps: '0',
    holder_rewards: '0',
    creator_fee_unclaimed: '0',
  };
}

function batches() {
  const out = [];
  for (let b = 0; b < 6; b++) {
    const events = [];
    for (let i = 0; i < 8; i++) events.push(trade(1000 + b, 1_700_000_000 + b * 30, b * 8 + i, 5 + b));
    out.push({
      type: 'batch',
      seq: b,
      slot: 1000 + b,
      events,
      marks: [],
      fills: [],
      account: { cash_lamports: '10000000000', positions: [] },
    });
  }
  out.push({ type: 'done', seq: 6, reason: 'end_of_data', account: { cash_lamports: '10000000000', positions: [] } });
  return out;
}

async function runOnce() {
  const child = spawn(process.execPath, ['main.ts'], { cwd: new URL('.', import.meta.url).pathname });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  const lines = [hello(), ...batches()].map((m) => JSON.stringify(m)).join('\n') + '\n';
  child.stdin.end(lines);
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.strictEqual(code, 0, `bot exited ${code}: ${stderr}`);
  return stdout.trim().split('\n').filter(Boolean);
}

const first = await runOnce();
const second = await runOnce();
assert.deepStrictEqual(first, second, 'replies must be byte-identical across runs');
assert.strictEqual(first.length, 6, 'exactly one reply per batch');
for (const line of first) {
  const reply = JSON.parse(line);
  assert.strictEqual(reply.type, 'reply');
  assert.ok(Array.isArray(reply.orders));
  assert.ok(reply.orders.length <= 16, 'orders within per-batch cap');
  for (const o of reply.orders) {
    assert.ok(!o.client_id.startsWith('_'), 'client_id not reserved');
    if (o.side === 'buy') {
      // 1% of real reserve: real reserve here is at most 10 SOL.
      assert.ok(BigInt(o.quote_lamports) <= 100_000_000n, 'buy within 1% size cap');
    }
  }
}
console.log('test.mjs: ok (one reply/batch, caps respected, deterministic 2x)');
