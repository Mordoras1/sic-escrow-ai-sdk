import { tool } from "ai";
import { z } from "zod";
import {
  asAddress,
  assertSupportedChain,
  createSicClient,
  createSicReader,
  formatUnitsExact,
  type SicClient,
  type SicReader,
  type TaskView,
} from "sic-escrow-mcp";

export interface SicAiToolsOptions {
  /** Reader or full signer client from sic-escrow-mcp */
  client: SicReader | SicClient;
  /** Safe by default: write tools refuse execution unless explicitly enabled. */
  allowWrites?: boolean;
  /** Safe by default: refuses Base mainnet (chainId 8453) unless true or SIC_MAINNET=true. */
  allowMainnet?: boolean;
  /** Maximum USDC amount (human units, e.g. 5 for 5 USDC) allowed per posted task. Default: 5. */
  maxTaskUsdc?: number;
}

export interface SicEnvOptions {
  rpcUrl?: string;
  escrowAddress?: string;
  usdcAddress?: string;
  privateKey?: string;
  allowWrites?: boolean;
  allowMainnet?: boolean;
  maxTaskUsdc?: number;
}

const PRIVATE_KEY_RE = /0x[a-fA-F0-9]{64}/g;

/** Redacts 32-byte hex strings that could be private keys while preserving hashes if desired. */
export function redactSecrets(input: string, knownSecrets: string[] = []): string {
  let out = input;
  for (const secret of knownSecrets) {
    if (secret && secret.length >= 16) {
      out = out.split(secret).join("[REDACTED_KEY]");
    }
  }
  return out;
}

function isSignerClient(client: SicReader | SicClient): client is SicClient {
  return typeof (client as SicClient).postTask === "function";
}

function isMainnetAllowed(explicit?: boolean): boolean {
  if (explicit === true) return true;
  const raw = process.env.SIC_MAINNET?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function parseUsdcToUnits(usdcAmount: string | number, decimals: number): bigint {
  const s = typeof usdcAmount === "number" ? usdcAmount.toString() : usdcAmount.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) {
    throw new Error(`Invalid USDC amount: "${s}". Expected a non-negative decimal number.`);
  }
  const [whole, frac = ""] = s.split(".");
  if (frac.length > decimals) {
    throw new Error(`Amount "${s}" exceeds token precision (${decimals} decimals).`);
  }
  const padded = frac.padEnd(decimals, "0");
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(padded || "0");
}

function serializeTask(t: TaskView, decimals: number, symbol: string) {
  return {
    id: t.id.toString(),
    poster: t.poster,
    worker: t.worker,
    amountRaw: t.amount.toString(),
    amountFormatted: `${formatUnitsExact(t.amount, decimals)} ${symbol}`,
    deadline: t.deadline.toString(),
    postedAt: t.postedAt.toString(),
    submittedAt: t.submittedAt.toString(),
    feeBpsSnapshot: t.feeBpsSnapshot,
    status: t.status,
    statusName: t.statusName,
    specHash: t.specHash,
    resultHash: t.resultHash,
  };
}

/**
 * Creates a safe-by-default Vercel AI SDK toolset backed by sic-escrow-mcp.
 * - Read tools work without a private key.
 * - Write tools refuse execution unless allowWrites === true AND a signer client is provided.
 * - Base mainnet (chainId 8453) is refused unless allowMainnet === true or SIC_MAINNET=true.
 * - Enforces maxTaskUsdc spending cap on sic_post_task.
 */
export function createSicAiTools(options: SicAiToolsOptions) {
  const { client } = options;
  const allowWrites = options.allowWrites === true;
  const allowMainnet = isMainnetAllowed(options.allowMainnet);
  const maxTaskUsdc = options.maxTaskUsdc ?? 5;

  // Enforce chain safety immediately on construction
  assertSupportedChain(client.chainId, allowMainnet);

  function requireSigner(action: string): SicClient {
    if (!allowWrites) {
      throw new Error(
        `Write tool "${action}" refused: safe-by-default read-only mode is active. Set allowWrites: true (or SIC_MCP_ALLOW_WRITES=true) to enable on-chain writes.`
      );
    }
    if (!isSignerClient(client)) {
      throw new Error(
        `Write tool "${action}" refused: client is read-only (no signer configured). Provide a SicClient with a signer.`
      );
    }
    assertSupportedChain(client.chainId, allowMainnet);
    return client;
  }

  return {
    sic_read_config: tool({
      description: "Read the SIC escrow contract configuration, fee schedule, caps, and pause status.",
      parameters: z.object({}),
      execute: async () => {
        const [cfg, decimals, symbol] = await Promise.all([
          client.readConfig(),
          client.decimals(),
          client.symbol(),
        ]);
        return {
          chainId: cfg.chainId,
          escrow: cfg.escrow,
          usdc: cfg.usdc,
          version: cfg.version,
          feeBps: cfg.feeBps,
          maxFeeBps: cfg.maxFeeBps,
          reviewWindowSec: cfg.reviewWindow.toString(),
          newTasksPaused: cfg.newTasksPaused,
          nextTaskId: cfg.nextTaskId.toString(),
          totalEscrowed: `${formatUnitsExact(cfg.totalEscrowed, decimals)} ${symbol}`,
          maxTaskAmount: `${formatUnitsExact(cfg.maxTaskAmount, decimals)} ${symbol}`,
          maxTotalEscrowed: `${formatUnitsExact(cfg.maxTotalEscrowed, decimals)} ${symbol}`,
          writesEnabled: allowWrites && isSignerClient(client),
        };
      },
    }),

    sic_list_tasks: tool({
      description: "List tasks on the SIC escrow contract, optionally filtered by status name (e.g. Open, Assigned, Submitted, Accepted).",
      parameters: z.object({
        status: z
          .enum(["Open", "Assigned", "Submitted", "Disputed", "Accepted", "Refunded", "Resolved", "Cancelled"])
          .optional()
          .describe("Optional task status filter"),
      }),
      execute: async ({ status }) => {
        const [tasks, decimals, symbol] = await Promise.all([
          client.listTasks(),
          client.decimals(),
          client.symbol(),
        ]);
        const filtered = status ? tasks.filter((t) => t.statusName === status) : tasks;
        return {
          count: filtered.length,
          tasks: filtered.map((t) => serializeTask(t, decimals, symbol)),
        };
      },
    }),

    sic_read_task: tool({
      description: "Read full details for a single SIC task by numeric taskId.",
      parameters: z.object({
        taskId: z.string().regex(/^\d+$/, "taskId must be a non-negative integer string"),
      }),
      execute: async ({ taskId }) => {
        const [task, decimals, symbol] = await Promise.all([
          client.readTask(BigInt(taskId)),
          client.decimals(),
          client.symbol(),
        ]);
        return serializeTask(task, decimals, symbol);
      },
    }),

    sic_quote_fee: tool({
      description: "Quote the SIC protocol fee and net worker payout for a given USDC task amount.",
      parameters: z.object({
        amountUsdc: z.union([z.string(), z.number()]).describe("Task reward in human USDC units, e.g. '25' or 10.5"),
      }),
      execute: async ({ amountUsdc }) => {
        const [decimals, symbol] = await Promise.all([client.decimals(), client.symbol()]);
        const units = parseUsdcToUnits(amountUsdc, decimals);
        const q = await client.quoteFee(units);
        return {
          gross: `${formatUnitsExact(units, decimals)} ${symbol}`,
          fee: `${formatUnitsExact(q.fee, decimals)} ${symbol}`,
          workerNet: `${formatUnitsExact(q.workerNet, decimals)} ${symbol}`,
        };
      },
    }),

    sic_preview_release: tool({
      description: "Preview the exact payout breakdown (workerNet, protocol fee, posterRefund) if a task is accepted.",
      parameters: z.object({
        taskId: z.string().regex(/^\d+$/),
      }),
      execute: async ({ taskId }) => {
        const [preview, decimals, symbol] = await Promise.all([
          client.previewRelease(BigInt(taskId)),
          client.decimals(),
          client.symbol(),
        ]);
        return {
          taskId,
          workerNet: `${formatUnitsExact(preview.workerNet, decimals)} ${symbol}`,
          fee: `${formatUnitsExact(preview.fee, decimals)} ${symbol}`,
          posterRefund: `${formatUnitsExact(preview.posterRefund, decimals)} ${symbol}`,
        };
      },
    }),

    sic_balance_of: tool({
      description: "Check the USDC balance of an EVM address on the configured SIC chain.",
      parameters: z.object({
        address: z.string().describe("0x-prefixed EVM address"),
      }),
      execute: async ({ address }) => {
        const checked = asAddress(address, "address");
        const [bal, decimals, symbol] = await Promise.all([
          client.balanceOf(checked),
          client.decimals(),
          client.symbol(),
        ]);
        return {
          address: checked,
          balanceRaw: bal.toString(),
          balanceFormatted: `${formatUnitsExact(bal, decimals)} ${symbol}`,
        };
      },
    }),

    sic_post_task: tool({
      description: "Post a new USDC-funded task to SIC escrow (write operation; requires allowWrites=true and respects maxTaskUsdc cap).",
      parameters: z.object({
        amountUsdc: z.union([z.string(), z.number()]).describe("Reward in USDC, e.g. '2.5'"),
        deadlineSecondsFromNow: z.number().int().positive().describe("Seconds from now until task deadline"),
        spec: z.string().min(1).describe("Task specification text (hashed on-chain with keccak256)"),
      }),
      execute: async ({ amountUsdc, deadlineSecondsFromNow, spec }) => {
        const signer = requireSigner("sic_post_task");
        const [decimals, symbol] = await Promise.all([signer.decimals(), signer.symbol()]);
        const units = parseUsdcToUnits(amountUsdc, decimals);
        const capUnits = parseUsdcToUnits(maxTaskUsdc, decimals);
        if (units > capUnits) {
          throw new Error(
            `Refused: amount ${formatUnitsExact(units, decimals)} ${symbol} exceeds configured maxTaskUsdc cap (${maxTaskUsdc} ${symbol}).`
          );
        }
        const deadline = BigInt(Math.floor(Date.now() / 1000) + deadlineSecondsFromNow);
        const res = await signer.postTask(units, deadline, spec);
        return {
          taskId: res.taskId.toString(),
          txHash: res.hash,
          amountFormatted: `${formatUnitsExact(units, decimals)} ${symbol}`,
          deadline: deadline.toString(),
        };
      },
    }),

    sic_claim_task: tool({
      description: "Claim an Open SIC task as the worker agent (write operation).",
      parameters: z.object({
        taskId: z.string().regex(/^\d+$/),
      }),
      execute: async ({ taskId }) => {
        const signer = requireSigner("sic_claim_task");
        const res = await signer.claimTask(BigInt(taskId));
        return { taskId, worker: signer.account, txHash: res.hash };
      },
    }),

    sic_submit_result: tool({
      description: "Submit a completed task result payload (hashed on-chain) as the assigned worker (write operation).",
      parameters: z.object({
        taskId: z.string().regex(/^\d+$/),
        result: z.string().min(1).describe("Deliverable text or 0x bytes32 hash"),
      }),
      execute: async ({ taskId, result }) => {
        const signer = requireSigner("sic_submit_result");
        const res = await signer.submitResult(BigInt(taskId), result);
        return { taskId, worker: signer.account, txHash: res.hash };
      },
    }),

    sic_accept_task: tool({
      description: "Accept a submitted task result as the poster, releasing escrowed USDC to the worker minus protocol fee (write operation).",
      parameters: z.object({
        taskId: z.string().regex(/^\d+$/),
      }),
      execute: async ({ taskId }) => {
        const signer = requireSigner("sic_accept_task");
        const res = await signer.acceptTask(BigInt(taskId));
        return { taskId, poster: signer.account, txHash: res.hash };
      },
    }),

    sic_refund_task: tool({
      description: "Refund an expired uncompleted SIC task back to the poster (write operation).",
      parameters: z.object({
        taskId: z.string().regex(/^\d+$/),
      }),
      execute: async ({ taskId }) => {
        const signer = requireSigner("sic_refund_task");
        const res = await signer.refundTask(BigInt(taskId));
        return { taskId, poster: signer.account, txHash: res.hash };
      },
    }),

    sic_cancel_task: tool({
      description: "Cancel an Open (unclaimed) SIC task as the poster (write operation).",
      parameters: z.object({
        taskId: z.string().regex(/^\d+$/),
      }),
      execute: async ({ taskId }) => {
        const signer = requireSigner("sic_cancel_task");
        const res = await signer.cancelTask(BigInt(taskId));
        return { taskId, poster: signer.account, txHash: res.hash };
      },
    }),
  };
}

/**
 * Convenience factory that connects to SIC via environment variables or explicit options.
 * Safe by default: read-only unless allowWrites=true (or SIC_MCP_ALLOW_WRITES=true).
 */
export async function createSicAiToolsFromEnv(opts: SicEnvOptions = {}) {
  const rpcUrl = opts.rpcUrl ?? process.env.SIC_RPC_URL ?? "http://127.0.0.1:8545";
  const escrow = asAddress(opts.escrowAddress ?? process.env.SIC_ESCROW_ADDRESS ?? "", "SIC_ESCROW_ADDRESS");
  const usdc = asAddress(opts.usdcAddress ?? process.env.SIC_USDC_ADDRESS ?? "", "SIC_USDC_ADDRESS");
  const privateKey = opts.privateKey ?? process.env.SIC_PRIVATE_KEY;
  const allowWrites =
    opts.allowWrites ?? (process.env.SIC_MCP_ALLOW_WRITES?.trim().toLowerCase() === "true");
  const maxTaskUsdc =
    opts.maxTaskUsdc ?? (process.env.SIC_MCP_MAX_TASK_USDC ? Number(process.env.SIC_MCP_MAX_TASK_USDC) : 5);

  const client: SicReader | SicClient =
    privateKey && allowWrites
      ? await createSicClient({ rpcUrl, escrow, usdc, privateKey })
      : await createSicReader({ rpcUrl, escrow, usdc });

  return createSicAiTools({
    client,
    allowWrites,
    allowMainnet: opts.allowMainnet,
    maxTaskUsdc,
  });
}

export { PRIVATE_KEY_RE };
