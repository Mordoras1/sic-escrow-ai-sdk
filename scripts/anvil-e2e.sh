#!/usr/bin/env bash
# Real local Anvil E2E test for sic-escrow-ai-sdk against siccfo/sic-escrow contracts.
# Uses public Foundry Anvil development keys ONLY on chain 31337 (never mainnet).
set -euo pipefail

SDK_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UPSTREAM_ROOT="${SIC_UPSTREAM_DIR:-$(cd "${SDK_ROOT}/../upstream" && pwd)}"
PORT="${SIC_ANVIL_PORT:-18545}"
RPC="http://127.0.0.1:${PORT}"

# Public Foundry Anvil dev keys (from Foundry book, zero real value, local 31337 only)
ANVIL_DEPLOYER_KEY="0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
ANVIL_POSTER_KEY="0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6"
ANVIL_WORKER_KEY="0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a"

for cmd in anvil forge cast node npm; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Missing required tool: $cmd" >&2
    exit 1
  fi
done

ANVIL_PID=""
cleanup() {
  if [[ -n "${ANVIL_PID}" ]] && kill -0 "${ANVIL_PID}" 2>/dev/null; then
    kill "${ANVIL_PID}" 2>/dev/null || true
    wait "${ANVIL_PID}" 2>/dev/null || true
  fi
}
trap cleanup EXIT

echo "Starting local Anvil on ${RPC} (chainId 31337)..."
anvil --host 127.0.0.1 --port "${PORT}" --chain-id 31337 --silent > /tmp/sic-ai-sdk-anvil.log 2>&1 &
ANVIL_PID=$!

for _ in $(seq 1 50); do
  if cast chain-id --rpc-url "${RPC}" >/dev/null 2>&1; then
    break
  fi
  sleep 0.1
done

echo "Deploying MockUSDC + SICEscrow from ${UPSTREAM_ROOT}..."
(
  cd "${UPSTREAM_ROOT}"
  PRIVATE_KEY="${ANVIL_DEPLOYER_KEY}" forge script script/DeployLocal.s.sol:DeployLocal     --rpc-url "${RPC}" --broadcast --non-interactive >/tmp/sic-deploy.log 2>&1
)

BROADCAST="${UPSTREAM_ROOT}/broadcast/DeployLocal.s.sol/31337/run-latest.json"
USDC_ADDR=$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(j.transactions.find(t=>t.transactionType==="CREATE"&&t.contractName==="MockUSDC").contractAddress)' "${BROADCAST}")
ESCROW_ADDR=$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(j.transactions.find(t=>t.transactionType==="CREATE"&&t.contractName==="SICEscrow").contractAddress)' "${BROADCAST}")

echo "Deployed MockUSDC=${USDC_ADDR} SICEscrow=${ESCROW_ADDR}"

cd "${SDK_ROOT}"
SIC_RPC_URL="${RPC}" SIC_USDC_ADDRESS="${USDC_ADDR}" SIC_ESCROW_ADDRESS="${ESCROW_ADDR}" SIC_POSTER_KEY="${ANVIL_POSTER_KEY}" SIC_WORKER_KEY="${ANVIL_WORKER_KEY}" npm run demo
