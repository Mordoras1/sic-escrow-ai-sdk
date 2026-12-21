import test from "node:test";
import assert from "node:assert/strict";
import type { Address } from "viem";
import { createSicAiTools, redactSecrets } from "../src/index.ts";
import { createMockSicNetwork } from "../src/mock.ts";

const POSTER = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as Address;
const WORKER = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" as Address;
const ctx = { toolCallId: "t1", messages: [] as any[] };

test("safe-by-default refuses writes when allowWrites is omitted or false", async () => {
  const net = createMockSicNetwork(31337);
  net.mint(POSTER, 50_000_000n);
  const tools = createSicAiTools({ client: net.clientFor(POSTER) });

  const cfg = await tools.sic_read_config.execute({}, ctx);
  assert.equal(cfg.writesEnabled, false);

  await assert.rejects(
    () => tools.sic_post_task.execute({ amountUsdc: "1", deadlineSecondsFromNow: 3600, spec: "test" }, ctx),
    /safe-by-default read-only mode/
  );
});

test("refuses Base mainnet (chainId 8453) unless allowMainnet=true or SIC_MAINNET=true", () => {
  const prev = process.env.SIC_MAINNET;
  delete process.env.SIC_MAINNET;
  try {
    const mainnetMock = createMockSicNetwork(8453);
    assert.throws(() => createSicAiTools({ client: mainnetMock.clientFor(POSTER) }), /Base mainnet/);

    const tools = createSicAiTools({ client: mainnetMock.clientFor(POSTER), allowMainnet: true });
    assert.ok(tools.sic_read_config);
  } finally {
    if (prev !== undefined) process.env.SIC_MAINNET = prev;
  }
});

test("enforces maxTaskUsdc spending cap", async () => {
  const net = createMockSicNetwork(31337);
  net.mint(POSTER, 100_000_000n);
  const tools = createSicAiTools({ client: net.clientFor(POSTER), allowWrites: true, maxTaskUsdc: 5 });

  await assert.rejects(
    () => tools.sic_post_task.execute({ amountUsdc: "10", deadlineSecondsFromNow: 3600, spec: "too big" }, ctx),
    /exceeds configured maxTaskUsdc cap/
  );
});

test("full two-agent lifecycle: post -> claim -> submit -> accept pays 99.50% to worker", async () => {
  const net = createMockSicNetwork(31337);
  net.mint(POSTER, 100_000_000n); // 100 USDC

  const posterTools = createSicAiTools({ client: net.clientFor(POSTER), allowWrites: true, maxTaskUsdc: 25 });
  const workerTools = createSicAiTools({ client: net.clientFor(WORKER), allowWrites: true, maxTaskUsdc: 25 });

  const quote = await posterTools.sic_quote_fee.execute({ amountUsdc: "25" }, ctx);
  assert.equal(quote.fee, "0.125000 USDC");
  assert.equal(quote.workerNet, "24.875000 USDC");

  const posted = await posterTools.sic_post_task.execute(
    { amountUsdc: "25", deadlineSecondsFromNow: 3600, spec: "Build Vercel AI SDK integration" },
    ctx
  );
  assert.equal(posted.taskId, "1");

  const listed = await workerTools.sic_list_tasks.execute({ status: "Open" }, ctx);
  assert.equal(listed.count, 1);

  await workerTools.sic_claim_task.execute({ taskId: "1" }, ctx);
  await workerTools.sic_submit_result.execute({ taskId: "1", result: "All tests passing" }, ctx);

  const preview = await posterTools.sic_preview_release.execute({ taskId: "1" }, ctx);
  assert.equal(preview.workerNet, "24.875000 USDC");

  await posterTools.sic_accept_task.execute({ taskId: "1" }, ctx);

  const taskAfter = await posterTools.sic_read_task.execute({ taskId: "1" }, ctx);
  assert.equal(taskAfter.statusName, "Accepted");

  const workerBal = await workerTools.sic_balance_of.execute({ address: WORKER }, ctx);
  const posterBal = await posterTools.sic_balance_of.execute({ address: POSTER }, ctx);
  assert.equal(workerBal.balanceFormatted, "24.875000 USDC");
  assert.equal(posterBal.balanceFormatted, "75.000000 USDC");
});

test("poster can cancel an Open task and recover full USDC", async () => {
  const net = createMockSicNetwork(31337);
  net.mint(POSTER, 20_000_000n);
  const posterTools = createSicAiTools({ client: net.clientFor(POSTER), allowWrites: true, maxTaskUsdc: 25 });

  const posted = await posterTools.sic_post_task.execute(
    { amountUsdc: "10", deadlineSecondsFromNow: 3600, spec: "Cancel me" },
    ctx
  );
  await posterTools.sic_cancel_task.execute({ taskId: posted.taskId }, ctx);

  const bal = await posterTools.sic_balance_of.execute({ address: POSTER }, ctx);
  assert.equal(bal.balanceFormatted, "20.000000 USDC");
});

test("redactSecrets masks private keys without exposing them", () => {
  const fakeKey = "0x" + "ab".repeat(32);
  const out = redactSecrets(`failed with key ${fakeKey}`, [fakeKey]);
  assert.equal(out.includes(fakeKey), false);
  assert.equal(out.includes("[REDACTED_KEY]"), true);
});
