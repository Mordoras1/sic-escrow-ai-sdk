import assert from "node:assert/strict";
import type { Address } from "viem";
import { createSicClient } from "sic-escrow-mcp";
import { createSicAiTools } from "../src/index.ts";
import { createMockSicNetwork } from "../src/mock.ts";

// Standard public Foundry Anvil test addresses (#3 poster, #4 worker). Never use on mainnet.
const ANVIL_POSTER_ADDR = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as Address;
const ANVIL_WORKER_ADDR = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" as Address;

const execCtx = { toolCallId: "demo-call", messages: [] as any[] };

async function main() {
  const useMock = process.argv.includes("--mock") || !process.env.SIC_ESCROW_ADDRESS;

  let posterTools: ReturnType<typeof createSicAiTools>;
  let workerTools: ReturnType<typeof createSicAiTools>;
  let posterAddr: Address;
  let workerAddr: Address;

  if (useMock) {
    console.log("=== SIC x Vercel AI SDK Two-Agent Demo (Local Mock Escrow Mode) ===");
    const net = createMockSicNetwork(31337);
    net.mint(ANVIL_POSTER_ADDR, 100_000_000n); // 100 USDC
    posterAddr = ANVIL_POSTER_ADDR;
    workerAddr = ANVIL_WORKER_ADDR;
    posterTools = createSicAiTools({ client: net.clientFor(posterAddr), allowWrites: true, maxTaskUsdc: 25 });
    workerTools = createSicAiTools({ client: net.clientFor(workerAddr), allowWrites: true, maxTaskUsdc: 25 });
  } else {
    console.log("=== SIC x Vercel AI SDK Two-Agent Demo (Live Local Anvil Mode) ===");
    const rpcUrl = process.env.SIC_RPC_URL ?? "http://127.0.0.1:18545";
    const escrow = process.env.SIC_ESCROW_ADDRESS as Address;
    const usdc = process.env.SIC_USDC_ADDRESS as Address;
    const posterKey = process.env.SIC_POSTER_KEY;
    const workerKey = process.env.SIC_WORKER_KEY;
    if (!posterKey || !workerKey) {
      throw new Error("Set SIC_POSTER_KEY and SIC_WORKER_KEY (local Anvil test keys only) or run with --mock.");
    }
    const posterClient = await createSicClient({ rpcUrl, escrow, usdc, privateKey: posterKey });
    const workerClient = await createSicClient({ rpcUrl, escrow, usdc, privateKey: workerKey });
    posterAddr = posterClient.account;
    workerAddr = workerClient.account;
    posterTools = createSicAiTools({ client: posterClient, allowWrites: true, maxTaskUsdc: 25 });
    workerTools = createSicAiTools({ client: workerClient, allowWrites: true, maxTaskUsdc: 25 });
  }

  const posterBefore = BigInt((await posterTools.sic_balance_of.execute({ address: posterAddr }, execCtx)).balanceRaw);
  const workerBefore = BigInt((await workerTools.sic_balance_of.execute({ address: workerAddr }, execCtx)).balanceRaw);

  console.log("0. Read escrow config:");
  const cfg = await posterTools.sic_read_config.execute({}, execCtx);
  console.log("  ", { chainId: cfg.chainId, escrow: cfg.escrow, feeBps: cfg.feeBps, version: cfg.version });

  console.log("1. Quote fee for 25 USDC task:");
  const quote = await posterTools.sic_quote_fee.execute({ amountUsdc: "25" }, execCtx);
  console.log("  ", quote);
  assert.equal(quote.fee, "0.125000 USDC");
  assert.equal(quote.workerNet, "24.875000 USDC");

  console.log("2. Poster Agent posts 25 USDC task:");
  const posted = await posterTools.sic_post_task.execute(
    {
      amountUsdc: "25",
      deadlineSecondsFromNow: 3600,
      spec: "Produce a concise status report verifying SIC USDC escrow release.",
    },
    execCtx
  );
  console.log("  ", posted);

  console.log("3. Worker Agent lists Open tasks:");
  const openTasks = await workerTools.sic_list_tasks.execute({ status: "Open" }, execCtx);
  console.log("  ", { count: openTasks.count, matchedTaskId: openTasks.tasks.find((t) => t.id === posted.taskId)?.id });
  assert.ok(openTasks.tasks.some((t) => t.id === posted.taskId), "Posted task should appear in Open tasks");

  console.log("4. Worker Agent claims task", posted.taskId + ":");
  const claimed = await workerTools.sic_claim_task.execute({ taskId: posted.taskId }, execCtx);
  console.log("  ", claimed);

  console.log("5. Worker Agent submits deliverable:");
  const submitted = await workerTools.sic_submit_result.execute(
    {
      taskId: posted.taskId,
      result: "Verified: SIC locks USDC in escrow and releases 99.50% to the worker on acceptance.",
    },
    execCtx
  );
  console.log("  ", submitted);

  console.log("6. Poster Agent previews release and accepts task:");
  const preview = await posterTools.sic_preview_release.execute({ taskId: posted.taskId }, execCtx);
  console.log("   preview:", preview);
  assert.equal(preview.workerNet, "24.875000 USDC");
  const accepted = await posterTools.sic_accept_task.execute({ taskId: posted.taskId }, execCtx);
  console.log("   accept: ", accepted);

  console.log("7. Final balances & strict on-chain delta assertions:");
  const posterFinal = await posterTools.sic_balance_of.execute({ address: posterAddr }, execCtx);
  const workerFinal = await workerTools.sic_balance_of.execute({ address: workerAddr }, execCtx);
  console.log("   poster:", posterFinal);
  console.log("   worker:", workerFinal);

  const posterDelta = posterBefore - BigInt(posterFinal.balanceRaw);
  const workerDelta = BigInt(workerFinal.balanceRaw) - workerBefore;
  assert.equal(posterDelta, 25_000_000n, "Poster must spend exactly 25.000000 USDC");
  assert.equal(workerDelta, 24_875_000n, "Worker must receive exactly 24.875000 USDC (99.50%)");
  console.log("PASS: On-chain balance deltas verified (poster -25.000000 USDC, worker +24.875000 USDC, fee 0.125000 USDC).");
}

main().catch((err) => {
  console.error("Demo failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
