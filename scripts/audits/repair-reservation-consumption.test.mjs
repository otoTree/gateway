import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { ACCOUNT, FIXES, repair } from './repair-reservation-consumption.mjs';

async function fixture() {
  const db = new PGlite();
  await db.exec(`create table credit_accounts(account_id text primary key,balance_credits numeric(24,9),reserved_credits numeric(24,9),billing_version bigint,billing_synced_at timestamptz,updated_at timestamptz);
    create table generation_tasks(id text primary key,account_id text,api_request_id text,status text,billing_status text,captured_credits numeric(24,9));
    create table credit_ledger(id text primary key,transaction_id text,account_id text,task_id text,api_token_id text,api_request_id text,entry_type text,amount_credits numeric(24,9),balance_delta_credits numeric(24,9),reserved_delta_credits numeric(24,9),balance_after_credits numeric(24,9),reserved_after_credits numeric(24,9),account_version bigint,status text,idempotency_key text unique,reason text,metadata jsonb,applied_at timestamptz,attempt_count int,created_at timestamptz,updated_at timestamptz);
    create table billing_monthly_summaries(account_id text,period text,entry_count bigint,captured_credits numeric(24,9),created_at timestamptz,updated_at timestamptz,primary key(account_id,period));`);
  await db.query('insert into credit_accounts values($1,10000,10,5,now(),now())', [ACCOUNT]);
  // Opening ledger balances include the two erroneous consumptions below.
  await db.query("insert into credit_ledger(id,account_id,balance_delta_credits,reserved_delta_credits,status,idempotency_key) values('opening',$1,10007.5,1097.5,'applied','opening')", [ACCOUNT]);
  for (const f of FIXES) {
    await db.query('insert into generation_tasks values($1,$2,$3,$4,$5,$6)', [f.task, ACCOUNT, f.request, f.status, f.billing, f.captured]);
    await db.query(`insert into credit_ledger(id,account_id,task_id,api_request_id,entry_type,amount_credits,balance_delta_credits,reserved_delta_credits,status,idempotency_key)
      values($1,$2,$3,$4,$5,$6,$7,$8,'applied',$1)`, [f.source, ACCOUNT, f.task, f.request, f.type, f.amount, f.balance, `-${f.amount}`]);
  }
  const run = options => db.transaction(tx => repair(async (text, params) => (await tx.query(text, params)).rows, options));
  return { db, run };
}

test('append both corrections atomically; preserve balance; replay and dry run write nothing', async () => {
  const { db, run } = await fixture();
  try {
    const dry = await run();
    assert.equal(dry.inserted.length, 0);
    assert.equal(dry.after.reserved_credits, '10.000000000');
    const first = await run({ apply: true });
    assert.equal(first.inserted.length, 2);
    assert.equal(first.after.reserved_credits, '1097.500000000');
    assert.equal(first.after.balance_credits, '10000.000000000');
    assert.equal(String(first.after.billing_version), '7');
    // Also recognize the historical JSONB-string representation from postgres.js.
    await db.query('update credit_ledger set metadata=to_jsonb(metadata::text) where metadata is not null');
    const replay = await run({ apply: true });
    assert.equal(replay.inserted.length, 0);
    assert.equal(String(replay.after.billing_version), '7');
    const { rows } = await db.query('select sum(entry_count)::text as entries,sum(captured_credits)::text as captured from billing_monthly_summaries');
    assert.deepEqual(rows[0], { entries: '2', captured: '0.000000000' });
  } finally { await db.close(); }
});

test('a mismatched second source rejects the whole repair', async () => {
  const { db, run } = await fixture();
  try {
    await db.query('update generation_tasks set billing_status=$1 where id=$2', ['reserved', FIXES[1].task]);
    await assert.rejects(run({ apply: true }), /Historical task changed/);
    const { rows } = await db.query('select reserved_credits::text,billing_version::text from credit_accounts');
    assert.deepEqual(rows[0], { reserved_credits: '10.000000000', billing_version: '5' });
  } finally { await db.close(); }
});

test('failure after first ledger insert rolls back both account and ledger writes', async () => {
  const { db } = await fixture();
  try {
    let insertions = 0;
    await assert.rejects(db.transaction(tx => repair(async (text, params) => {
      if (text.startsWith('insert into credit_ledger') && ++insertions === 2) throw new Error('injected insert failure');
      return (await tx.query(text, params)).rows;
    }, { apply: true })), /injected insert failure/);
    const { rows } = await db.query('select reserved_credits::text,billing_version::text from credit_accounts');
    assert.deepEqual(rows[0], { reserved_credits: '10.000000000', billing_version: '5' });
    assert.equal((await db.query('select * from credit_ledger where metadata is not null')).rows.length, 0);
    assert.equal((await db.query('select * from billing_monthly_summaries')).rows.length, 0);
  } finally { await db.close(); }
});
