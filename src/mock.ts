import type { Address, Hash, Hex } from "viem";
import { STATUS_NAMES, formatUnitsExact, hashPayload, type EscrowConfig, type SicClient, type TaskView } from "sic-escrow-mcp";

interface MockState {
  chainId: number;
  escrow: Address;
  usdc: Address;
  feeRecipient: Address;
  arbiter: Address;
  feeBps: number;
  nextTaskId: bigint;
  balances: Map<string, bigint>;
  tasks: Map<bigint, TaskView>;
  txSeq: number;
}

export function createMockSicNetwork(chainId = 31337) {
  const state: MockState = {
    chainId,
    escrow: "0x000000000000000000000000000000000000e5c0" as Address,
    usdc: "0x0000000000000000000000000000000000000006" as Address,
    feeRecipient: "0x000000000000000000000000000000000000f330" as Address,
    arbiter: "0x000000000000000000000000000000000000a1b1" as Address,
    feeBps: 50, // 0.50%
    nextTaskId: 1n,
    balances: new Map(),
    tasks: new Map(),
    txSeq: 1,
  };

  function nextHash(): Hash {
    const hex = (state.txSeq++).toString(16).padStart(64, "0");
    return `0x${hex}` as Hash;
  }

  function mint(account: Address, amount: bigint) {
    const k = account.toLowerCase();
    state.balances.set(k, (state.balances.get(k) ?? 0n) + amount);
  }

  function balance(account: Address): bigint {
    return state.balances.get(account.toLowerCase()) ?? 0n;
  }

  function clientFor(account: Address): SicClient {
    const ZERO_ADDR = "0x0000000000000000000000000000000000000000" as Address;
    const ZERO_HASH = ("0x" + "0".repeat(64)) as Hex;

    return {
      chainId: state.chainId,
      escrow: state.escrow,
      usdc: state.usdc,
      account,
      async readConfig(): Promise<EscrowConfig> {
        let total = 0n;
        for (const t of state.tasks.values()) {
          if (t.status === 1 || t.status === 2 || t.status === 3 || t.status === 4) total += t.amount;
        }
        return {
          chainId: state.chainId,
          usdc: state.usdc,
          escrow: state.escrow,
          feeRecipient: state.feeRecipient,
          arbiter: state.arbiter,
          feeBps: state.feeBps,
          maxFeeBps: 500,
          reviewWindow: 86400n,
          newTasksPaused: false,
          nextTaskId: state.nextTaskId,
          totalEscrowed: total,
          version: "0.4.0-mock",
          maxTaskAmount: 1_000_000_000n,
          maxTotalEscrowed: 10_000_000_000n,
          mainnetEnabled: state.chainId === 8453,
        };
      },
      async readTask(taskId: bigint): Promise<TaskView> {
        const t = state.tasks.get(taskId);
        if (!t) throw new Error(`Task ${taskId} not found`);
        return t;
      },
      async listTasks(): Promise<TaskView[]> {
        return Array.from(state.tasks.values());
      },
      async balanceOf(addr: Address): Promise<bigint> {
        return balance(addr);
      },
      async allowanceOf(): Promise<bigint> {
        return 10_000_000_000n;
      },
      async decimals(): Promise<number> {
        return 6;
      },
      async symbol(): Promise<string> {
        return "USDC";
      },
      async format(amount: bigint): Promise<string> {
        return formatUnitsExact(amount, 6);
      },
      async quoteFee(amount: bigint) {
        const fee = (amount * BigInt(state.feeBps)) / 10_000n;
        return { fee, workerNet: amount - fee };
      },
      async previewRelease(taskId: bigint) {
        const t = state.tasks.get(taskId);
        if (!t) throw new Error(`Task ${taskId} not found`);
        const fee = (t.amount * BigInt(t.feeBpsSnapshot)) / 10_000n;
        return { workerNet: t.amount - fee, fee, posterRefund: 0n };
      },
      async previewResolve(taskId: bigint, workerShareBps: number) {
        const t = state.tasks.get(taskId);
        if (!t) throw new Error(`Task ${taskId} not found`);
        const workerGross = (t.amount * BigInt(workerShareBps)) / 10_000n;
        const fee = (workerGross * BigInt(t.feeBpsSnapshot)) / 10_000n;
        return { workerNet: workerGross - fee, fee, posterRefund: t.amount - workerGross, workerGross };
      },
      async postTask(amount: bigint, deadline: bigint, spec: string) {
        const bal = balance(account);
        if (bal < amount) throw new Error("Insufficient USDC balance");
        state.balances.set(account.toLowerCase(), bal - amount);
        state.balances.set(state.escrow.toLowerCase(), balance(state.escrow) + amount);
        const id = state.nextTaskId++;
        state.tasks.set(id, {
          id,
          poster: account,
          worker: ZERO_ADDR,
          amount,
          deadline,
          postedAt: BigInt(Math.floor(Date.now() / 1000)),
          submittedAt: 0n,
          feeBpsSnapshot: state.feeBps,
          status: 1,
          statusName: STATUS_NAMES[1],
          specHash: hashPayload(spec),
          resultHash: ZERO_HASH,
          disputeReasonHash: ZERO_HASH,
        });
        return { taskId: id, hash: nextHash() };
      },
      async postAndAssign(amount: bigint, deadline: bigint, spec: string, worker: Address) {
        const r = await this.postTask(amount, deadline, spec);
        const t = state.tasks.get(r.taskId)!;
        t.worker = worker;
        t.status = 2;
        t.statusName = STATUS_NAMES[2];
        return r;
      },
      async claimTask(taskId: bigint) {
        const t = state.tasks.get(taskId);
        if (!t || t.status !== 1) throw new Error("Task is not Open");
        if (t.poster.toLowerCase() === account.toLowerCase()) throw new Error("PosterCannotWork");
        t.worker = account;
        t.status = 2;
        t.statusName = STATUS_NAMES[2];
        return { hash: nextHash() };
      },
      async assignWorker(taskId: bigint, worker: Address) {
        const t = state.tasks.get(taskId);
        if (!t || t.status !== 1) throw new Error("Task is not Open");
        t.worker = worker;
        t.status = 2;
        t.statusName = STATUS_NAMES[2];
        return { hash: nextHash() };
      },
      async submitResult(taskId: bigint, result: string) {
        const t = state.tasks.get(taskId);
        if (!t || t.status !== 2) throw new Error("Task is not Assigned");
        t.resultHash = hashPayload(result);
        t.submittedAt = BigInt(Math.floor(Date.now() / 1000));
        t.status = 3;
        t.statusName = STATUS_NAMES[3];
        return { hash: nextHash() };
      },
      async acceptTask(taskId: bigint) {
        const t = state.tasks.get(taskId);
        if (!t || t.status !== 3) throw new Error("Task is not Submitted");
        const fee = (t.amount * BigInt(t.feeBpsSnapshot)) / 10_000n;
        const workerNet = t.amount - fee;
        state.balances.set(state.escrow.toLowerCase(), balance(state.escrow) - t.amount);
        mint(t.worker, workerNet);
        mint(state.feeRecipient, fee);
        t.status = 5;
        t.statusName = STATUS_NAMES[5];
        return { hash: nextHash() };
      },
      async disputeTask(taskId: bigint, reason: string) {
        const t = state.tasks.get(taskId);
        if (!t) throw new Error("Task not found");
        t.disputeReasonHash = hashPayload(reason);
        t.status = 4;
        t.statusName = STATUS_NAMES[4];
        return { hash: nextHash() };
      },
      async resolveDispute(taskId: bigint) {
        const t = state.tasks.get(taskId);
        if (!t) throw new Error("Task not found");
        t.status = 7;
        t.statusName = STATUS_NAMES[7];
        return { hash: nextHash() };
      },
      async refundTask(taskId: bigint) {
        const t = state.tasks.get(taskId);
        if (!t) throw new Error("Task not found");
        state.balances.set(state.escrow.toLowerCase(), balance(state.escrow) - t.amount);
        mint(t.poster, t.amount);
        t.status = 6;
        t.statusName = STATUS_NAMES[6];
        return { hash: nextHash() };
      },
      async cancelTask(taskId: bigint) {
        const t = state.tasks.get(taskId);
        if (!t || t.status !== 1) throw new Error("Task is not Open");
        state.balances.set(state.escrow.toLowerCase(), balance(state.escrow) - t.amount);
        mint(t.poster, t.amount);
        t.status = 8;
        t.statusName = STATUS_NAMES[8];
        return { hash: nextHash() };
      },
      async finalizeTask(taskId: bigint) {
        return this.acceptTask(taskId);
      },
    };
  }

  return { state, mint, clientFor };
}
