import {
  concatHex,
  encodeAbiParameters,
  getAddress,
  hashTypedData,
  isAddress,
  isHex,
  keccak256,
  pad,
  slice,
  encodeFunctionData,
  toHex,
  zeroAddress,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import { getUserOperationHash } from "viem/account-abstraction";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { paymasterAbi, paymasterBytecode, paymasterRuntime, policyBytecode } from "./contracts";
import { sendEoaTransaction, subscriberAccount, publicClient, walletClientFor, type KernelAccount } from "./account";
import {
  AEVUM_BUNDLER,
  AEVUM_CHAIN_ID,
  DEMO_GAS_DEPOSIT,
  ECDSA_SIGNER,
  ENTRY_POINT,
  EXECUTE_SELECTOR,
  STABLECOIN_PAYMASTER,
  PAYMASTER_POST_OP_GAS,
  PAYMASTER_VERIFICATION_GAS,
  USEROP_CALL_GAS,
  USEROP_PRE_VERIFICATION_GAS,
  USEROP_VERIFICATION_GAS,
} from "./chain";
import { DEMO_PAYMASTER_FUNDED_KEY, DEMO_PAYMASTER_KEY, DEMO_POLICY_KEY, markDemo, readDemo } from "./demo";
import { kernelExecuteCallData } from "./keeperCall";

const SESSION_SECRET = "renewpay.sessionSecret";
const ENABLE_TYPEHASH = "0xb17ab1224aca0d4255ef8161acaf2ac121b8faa32a4b2258c912cc5f8308c505";
const UNSTAKE_DELAY = 86_400;
/** Rundler on this chain asks for about 1 gwei. A tip under that sits in the mempool. */
const PRIORITY_FEE_FLOOR = 1_000_000_000n;

/** Tip and fee cap for a UserOperation. Never under the bundler's quote or 1 gwei. */
export function userOpFees(baseFee: bigint, bundlerPriority: bigint): { maxPriorityFeePerGas: bigint; maxFeePerGas: bigint } {
  let maxPriorityFeePerGas = PRIORITY_FEE_FLOOR;
  if (baseFee > maxPriorityFeePerGas) maxPriorityFeePerGas = baseFee;
  if (bundlerPriority > maxPriorityFeePerGas) maxPriorityFeePerGas = bundlerPriority;
  return { maxPriorityFeePerGas, maxFeePerGas: maxPriorityFeePerGas + baseFee * 2n };
}

const FEE_FLOOR_KEY = "renewpay.feeFloor";

/** The queued attempt's fees, when the bundler says this one is not a replacement. */
export function replacementFees(message: string): { priority: bigint; fee: bigint } | "unknown" | null {
  if (!/replacement/i.test(message) || !/underpriced/i.test(message)) return null;
  const priority = message.match(/priority fee:?\s*(0x[0-9a-fA-F]+|\d+)/i);
  const fee = message.match(/(?:max fee|existing fee):?\s*(0x[0-9a-fA-F]+|\d+)/i);
  if (!priority?.[1] || !fee?.[1]) return "unknown";
  return { priority: BigInt(priority[1]), fee: BigInt(fee[1]) };
}

/** Twenty percent above the queued fees. Rundler requires ten percent. */
export function feesAboveQueue(
  current: { maxPriorityFeePerGas: bigint; maxFeePerGas: bigint },
  queued: { priority: bigint; fee: bigint } | "unknown",
): { maxPriorityFeePerGas: bigint; maxFeePerGas: bigint } {
  const raise = (value: bigint) => value + value / 5n + 1n;
  if (queued === "unknown") {
    return { maxPriorityFeePerGas: raise(current.maxPriorityFeePerGas), maxFeePerGas: raise(current.maxFeePerGas) };
  }
  let maxPriorityFeePerGas = raise(queued.priority);
  let maxFeePerGas = raise(queued.fee);
  if (current.maxPriorityFeePerGas > maxPriorityFeePerGas) maxPriorityFeePerGas = current.maxPriorityFeePerGas;
  if (current.maxFeePerGas > maxFeePerGas) maxFeePerGas = current.maxFeePerGas;
  if (maxFeePerGas < maxPriorityFeePerGas) maxFeePerGas = maxPriorityFeePerGas;
  return { maxPriorityFeePerGas, maxFeePerGas };
}

const nonceAbi = [
  {
    type: "function",
    name: "getNonce",
    stateMutability: "view",
    inputs: [
      { name: "sender", type: "address" },
      { name: "key", type: "uint192" },
    ],
    outputs: [{ name: "nonce", type: "uint256" }],
  },
] as const;

const kernelAbi = [
  {
    type: "function",
    name: "currentNonce",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint32" }],
  },
  {
    type: "function",
    name: "permissionConfig",
    stateMutability: "view",
    inputs: [{ name: "pId", type: "bytes4" }],
    outputs: [
      { name: "permissionFlag", type: "bytes2" },
      { name: "signer", type: "address" },
      { name: "policyData", type: "bytes22[]" },
    ],
  },
] as const;

export type PreparedCall = { to: Address; data: Hex; value: bigint };

let sessionMemory: Hex | "" = "";

function browserStore(kind: "session" | "local"): Storage | null {
  try {
    return kind === "session" ? sessionStorage : localStorage;
  } catch {
    return null;
  }
}

function readHex(store: Storage | null): Hex | "" {
  const value = store?.getItem(SESSION_SECRET) ?? "";
  return isHex(value) && value.length === 66 ? value : "";
}

/** This browser session only. A leftover localStorage copy is deleted. */
export function sessionSigner(): { privateKey: Hex; address: Address } {
  const lingering = browserStore("local");
  const fromLocal = readHex(lingering);
  lingering?.removeItem(SESSION_SECRET);
  const tab = browserStore("session");
  const privateKey = readHex(tab) || fromLocal || sessionMemory || generatePrivateKey();
  sessionMemory = privateKey;
  tab?.setItem(SESSION_SECRET, privateKey);
  return { privateKey, address: privateKeyToAccount(privateKey).address };
}

export function rotateSessionSigner(): Address {
  const privateKey = generatePrivateKey();
  sessionMemory = privateKey;
  browserStore("local")?.removeItem(SESSION_SECRET);
  browserStore("session")?.setItem(SESSION_SECRET, privateKey);
  return privateKeyToAccount(privateKey).address;
}

export function savedPolicy(): Address | null {
  const value = readDemo(DEMO_POLICY_KEY);
  return isAddress(value) ? getAddress(value) : null;
}

export function savedPaymaster(): Address | null {
  const value = readDemo(DEMO_PAYMASTER_KEY);
  if (!isAddress(value)) return null;
  const address = getAddress(value);
  if (address === STABLECOIN_PAYMASTER) {
    try {
      localStorage.removeItem(DEMO_PAYMASTER_KEY);
    } catch {
      /* the page is not in a browser */
    }
    return null;
  }
  return address;
}

export function requirePaymaster(): Address {
  const paymaster = savedPaymaster();
  if (!paymaster) throw new Error("Deploy the paymaster, then fund it, before this step.");
  return paymaster;
}

/** Drop a saved paymaster whose code still returns a context. The bundler rejects that. */
export async function acceptSavedPaymaster(): Promise<{ address: Address | null; replaced: boolean }> {
  const paymaster = savedPaymaster();
  if (!paymaster) return { address: null, replaced: false };
  const code = await publicClient.getCode({ address: paymaster });
  if (code?.toLowerCase() === paymasterRuntime().toLowerCase()) return { address: paymaster, replaced: false };
  try {
    localStorage.removeItem(DEMO_PAYMASTER_KEY);
    localStorage.removeItem(DEMO_PAYMASTER_FUNDED_KEY);
  } catch {
    /* the page is not in a browser */
  }
  return { address: null, replaced: true };
}

export function permissionIdFor(policy: Address, sessionKey: Address): Hex {
  const policyBytes = concatHex(["0x0000", policy]);
  const policyList = encodeAbiParameters([{ type: "bytes[]" }], [[policyBytes]]);
  const signerId = encodeAbiParameters([{ type: "bytes" }], [concatHex([ECDSA_SIGNER, sessionKey])]);
  const packed = encodeAbiParameters([{ type: "bytes[]" }], [[policyList, "0x0000", signerId]]);
  return slice(keccak256(packed), 0, 4);
}

export function enableDataFor(policy: Address, sessionKey: Address): Hex {
  const policyBytes = concatHex(["0x0000", policy]);
  const signerBytes = concatHex(["0x0000", ECDSA_SIGNER, sessionKey]);
  return encodeAbiParameters([{ type: "bytes[]" }], [[policyBytes, signerBytes]]);
}

export function validationIdFor(permissionId: Hex): Hex {
  return concatHex(["0x02", pad(permissionId, { size: 20, dir: "right" })]);
}

export function permissionNonceKey(mode: "0x00" | "0x01", permissionId: Hex): bigint {
  return BigInt(concatHex([mode, "0x02", pad(permissionId, { size: 20, dir: "right" }), "0x0000"]));
}

export function packEnableSignature(enableData: Hex, enableSignature: Hex, userOpSignature: Hex): Hex {
  return concatHex([
    zeroAddress,
    encodeAbiParameters(
      [{ type: "bytes" }, { type: "bytes" }, { type: "bytes" }, { type: "bytes" }, { type: "bytes" }],
      [enableData, "0x", EXECUTE_SELECTOR, enableSignature, userOpSignature],
    ),
  ]);
}

export function enableDigest(input: {
  account: Address;
  validationId: Hex;
  nonce: number;
  validatorData: Hex;
}): Hex {
  return hashTypedData({
    domain: { name: "Kernel", version: "0.3.1", chainId: AEVUM_CHAIN_ID, verifyingContract: input.account },
    types: {
      Enable: [
        { name: "validationId", type: "bytes21" },
        { name: "nonce", type: "uint32" },
        { name: "hook", type: "address" },
        { name: "validatorData", type: "bytes" },
        { name: "hookData", type: "bytes" },
        { name: "selectorData", type: "bytes" },
      ],
    },
    primaryType: "Enable",
    message: {
      validationId: input.validationId,
      nonce: input.nonce,
      hook: zeroAddress,
      validatorData: input.validatorData,
      hookData: "0x",
      selectorData: EXECUTE_SELECTOR,
    },
  });
}

export const KERNEL_ENABLE_TYPEHASH = ENABLE_TYPEHASH;

export async function deployPolicy(ethereum: EthereumProvider, from: Address): Promise<Address> {
  const address = await deploy(ethereum, from, policyBytecode);
  markDemo(DEMO_POLICY_KEY, address);
  return address;
}

export async function deployPaymaster(ethereum: EthereumProvider, from: Address): Promise<Address> {
  const address = await deploy(ethereum, from, paymasterBytecode);
  markDemo(DEMO_PAYMASTER_KEY, address);
  return address;
}

export async function fundPaymaster(ethereum: EthereumProvider, from: Address, paymaster: Address): Promise<Hash> {
  const hash = await sendEoaTransaction(ethereum, from, {
    to: paymaster,
    data: encodeFunctionData({ abi: paymasterAbi, functionName: "fund", args: [UNSTAKE_DELAY] }),
    value: DEMO_GAS_DEPOSIT,
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error("Funding the paymaster reverted.");
  markDemo(DEMO_PAYMASTER_FUNDED_KEY, "1");
  return hash;
}

async function deploy(ethereum: EthereumProvider, from: Address, bytecode: Hex): Promise<Address> {
  const hash = await sendEoaTransaction(ethereum, from, { data: bytecode });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success" || !receipt.contractAddress) throw new Error("The deploy reverted.");
  return receipt.contractAddress;
}

type Operation = {
  sender: Address;
  nonce: bigint;
  callData: Hex;
  callGasLimit: bigint;
  verificationGasLimit: bigint;
  preVerificationGas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  paymaster: Address;
  paymasterVerificationGasLimit: bigint;
  paymasterPostOpGasLimit: bigint;
  paymasterData: Hex;
  signature: Hex;
  factory?: Address;
  factoryData?: Hex;
};

export async function sendOwnerOperation(ethereum: EthereumProvider, calls: readonly PreparedCall[]): Promise<Hash> {
  const paymaster = await paymasterForOperation();
  await assertPaymasterFunded(paymaster);
  const account = await subscriberAccount(ethereum);
  const sender = await account.getAddress();
  const callData = kernelExecuteCallData(calls);
  const nonce = await account.getNonce();
  const operation = await fillOperation({ account, sender, nonce, callData, paymaster, signature: "0x" });
  return submitReplacing(operation, async (current) => {
    current.signature = await account.signUserOperation({ ...current, chainId: AEVUM_CHAIN_ID });
  });
}

export async function sendSessionRenewal(input: {
  ethereum: EthereumProvider;
  owner: Address;
  subscriber: Address;
  calls: readonly PreparedCall[];
  sessionKey: Address;
  privateKey: Hex;
}): Promise<{ hash: Hash; firstEnable: boolean }> {
  const paymaster = await paymasterForOperation();
  const policy = savedPolicy();
  if (!policy) throw new Error("Deploy the renew policy before renewing.");
  if (getAddress(privateKeyToAccount(input.privateKey).address) !== getAddress(input.sessionKey)) {
    throw new Error("This browser does not hold that session key. Subscribe again with the key shown here.");
  }
  await assertPaymasterFunded(paymaster);
  const account = await subscriberAccount(input.ethereum);
  const sender = await account.getAddress();
  if (getAddress(sender) !== getAddress(input.subscriber)) {
    throw new Error("The connected wallet does not own this subscriber account.");
  }
  const callData = kernelExecuteCallData(input.calls);
  const permissionId = permissionIdFor(policy, input.sessionKey);
  const enabled = await permissionEnabled(sender, permissionId);
  const mode = enabled ? "0x00" : "0x01";
  const nonce = await publicClient.readContract({
    address: ENTRY_POINT,
    abi: nonceAbi,
    functionName: "getNonce",
    args: [sender, permissionNonceKey(mode, permissionId)],
  });
  let enableSignature: Hex | null = null;
  let validatorData: Hex | null = null;
  if (!enabled) {
    const currentNonce = await publicClient.readContract({
      address: sender,
      abi: kernelAbi,
      functionName: "currentNonce",
    });
    validatorData = enableDataFor(policy, input.sessionKey);
    const wallet = walletClientFor(input.ethereum, input.owner);
    enableSignature = await wallet.signTypedData({
      account: input.owner,
      domain: { name: "Kernel", version: "0.3.1", chainId: AEVUM_CHAIN_ID, verifyingContract: sender },
      types: {
        Enable: [
          { name: "validationId", type: "bytes21" },
          { name: "nonce", type: "uint32" },
          { name: "hook", type: "address" },
          { name: "validatorData", type: "bytes" },
          { name: "hookData", type: "bytes" },
          { name: "selectorData", type: "bytes" },
        ],
      },
      primaryType: "Enable",
      message: {
        validationId: validationIdFor(permissionId),
        nonce: currentNonce,
        hook: zeroAddress,
        validatorData,
        hookData: "0x",
        selectorData: EXECUTE_SELECTOR,
      },
    });
  }
  const operation = await fillOperation({ account, sender, nonce, callData, paymaster, signature: "0x" });
  const hash = await submitReplacing(operation, async (current) => {
    const userOpHash = getUserOperationHash({
      userOperation: { ...current, signature: "0x" },
      entryPointAddress: ENTRY_POINT,
      entryPointVersion: "0.7",
      chainId: AEVUM_CHAIN_ID,
    });
    const sessionSignature = await privateKeyToAccount(input.privateKey).signMessage({ message: { raw: userOpHash } });
    const userOpSignature = concatHex(["0xff", sessionSignature]);
    current.signature =
      enableSignature && validatorData
        ? packEnableSignature(validatorData, enableSignature, userOpSignature)
        : userOpSignature;
  });
  return { hash, firstEnable: !enabled };
}

export async function sessionPermissionEnabled(account: Address, policy: Address, sessionKey: Address): Promise<boolean> {
  return permissionEnabled(account, permissionIdFor(policy, sessionKey));
}

export async function kernelEnableNonce(account: Address): Promise<number> {
  const nonce = await publicClient.readContract({
    address: account,
    abi: kernelAbi,
    functionName: "currentNonce",
  });
  return Number(nonce);
}

async function permissionEnabled(account: Address, permissionId: Hex): Promise<boolean> {
  const config = await publicClient.readContract({
    address: account,
    abi: kernelAbi,
    functionName: "permissionConfig",
    args: [permissionId],
  });
  return getAddress(config[1]) === ECDSA_SIGNER;
}

async function paymasterForOperation(): Promise<Address> {
  const accepted = await acceptSavedPaymaster();
  if (accepted.address) return accepted.address;
  if (accepted.replaced) {
    throw new Error("Deploy the paymaster again. The previous one is rejected because it returns a context.");
  }
  throw new Error("Deploy the paymaster, then fund it, before this step.");
}

async function assertPaymasterFunded(paymaster: Address): Promise<void> {
  const deposit = await publicClient.readContract({
    address: ENTRY_POINT,
    abi: [
      {
        type: "function",
        name: "balanceOf",
        stateMutability: "view",
        inputs: [{ name: "account", type: "address" }],
        outputs: [{ name: "", type: "uint256" }],
      },
    ],
    functionName: "balanceOf",
    args: [paymaster],
  });
  if (deposit === 0n) throw new Error("Fund the paymaster with 0.05 tQDAY first. The subscriber then pays 0.01 tUSD8.");
}

async function fillOperation(input: {
  account: KernelAccount;
  sender: Address;
  nonce: bigint;
  callData: Hex;
  paymaster: Address;
  signature: Hex;
}): Promise<Operation> {
  if (getAddress(input.paymaster) === STABLECOIN_PAYMASTER) {
    throw new Error("Deploy the paymaster, then fund it, before this step.");
  }
  const block = await publicClient.getBlock();
  const base = block.baseFeePerGas ?? 0n;
  const quoted = userOpFees(base, await quotedPriorityFee());
  const remembered = rememberedFeeFloor();
  let maxPriorityFeePerGas = quoted.maxPriorityFeePerGas;
  let maxFeePerGas = quoted.maxFeePerGas;
  if (remembered && remembered.priority > maxPriorityFeePerGas) maxPriorityFeePerGas = remembered.priority;
  if (remembered && remembered.fee > maxFeePerGas) maxFeePerGas = remembered.fee;
  if (maxFeePerGas < maxPriorityFeePerGas) maxFeePerGas = maxPriorityFeePerGas;
  const code = await publicClient.getCode({ address: input.sender });
  const operation: Operation = {
    sender: input.sender,
    nonce: input.nonce,
    callData: input.callData,
    callGasLimit: USEROP_CALL_GAS,
    verificationGasLimit: USEROP_VERIFICATION_GAS,
    preVerificationGas: USEROP_PRE_VERIFICATION_GAS,
    maxFeePerGas,
    maxPriorityFeePerGas,
    paymaster: input.paymaster,
    paymasterVerificationGasLimit: PAYMASTER_VERIFICATION_GAS,
    paymasterPostOpGasLimit: PAYMASTER_POST_OP_GAS,
    paymasterData: "0x",
    signature: input.signature,
  };
  if (!code || code === "0x") {
    const factoryArgs = await input.account.getFactoryArgs();
    operation.factory = factoryArgs.factory;
    operation.factoryData = factoryArgs.factoryData;
  }
  return operation;
}

async function submit(operation: Operation): Promise<Hash> {
  const rpc: Record<string, string> = {
    sender: operation.sender,
    nonce: toHex(operation.nonce),
    callData: operation.callData,
    callGasLimit: toHex(operation.callGasLimit),
    verificationGasLimit: toHex(operation.verificationGasLimit),
    preVerificationGas: toHex(operation.preVerificationGas),
    maxFeePerGas: toHex(operation.maxFeePerGas),
    maxPriorityFeePerGas: toHex(operation.maxPriorityFeePerGas),
    paymaster: operation.paymaster,
    paymasterVerificationGasLimit: toHex(operation.paymasterVerificationGasLimit),
    paymasterPostOpGasLimit: toHex(operation.paymasterPostOpGasLimit),
    paymasterData: operation.paymasterData,
    signature: operation.signature,
  };
  if (operation.factory && operation.factoryData && operation.factoryData !== "0x") {
    rpc.factory = operation.factory;
    rpc.factoryData = operation.factoryData;
  }
  const opHash = (await bundler("eth_sendUserOperation", [rpc, ENTRY_POINT])) as Hash;
  for (let attempt = 0; attempt < 45; attempt += 1) {
    const receipt = (await bundler("eth_getUserOperationReceipt", [opHash])) as {
      success?: boolean;
      reason?: string;
      receipt?: { transactionHash?: Hash };
    } | null;
    if (receipt) {
      clearFeeFloor();
      if (receipt.success === false) throw new Error(receipt.reason || "The UserOperation reverted.");
      const hash = receipt.receipt?.transactionHash;
      if (!hash) throw new Error("The UserOperation was included without a transaction hash.");
      return hash;
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error("The bundler did not include this subscription. Move tUSD8 onto the subscriber so it can pay the price and the 0.01 fee, then confirm again.");
}

async function submitReplacing(operation: Operation, sign: (operation: Operation) => Promise<void>): Promise<Hash> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await sign(operation);
    try {
      return await submit(operation);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const queued = replacementFees(message);
      if (queued === null || attempt === 1) throw error;
      const next = feesAboveQueue(operation, queued);
      operation.maxPriorityFeePerGas = next.maxPriorityFeePerGas;
      operation.maxFeePerGas = next.maxFeePerGas;
      rememberFeeFloor(next.maxPriorityFeePerGas, next.maxFeePerGas);
    }
  }
  throw new Error("A previous Confirm is still queued. Sign the replacement when the wallet asks.");
}

function rememberedFeeFloor(): { priority: bigint; fee: bigint } | null {
  try {
    const raw = sessionStorage.getItem(FEE_FLOOR_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { priority?: string; fee?: string };
    if (!parsed.priority || !parsed.fee) return null;
    return { priority: BigInt(parsed.priority), fee: BigInt(parsed.fee) };
  } catch {
    return null;
  }
}

function rememberFeeFloor(priority: bigint, fee: bigint): void {
  try {
    sessionStorage.setItem(FEE_FLOOR_KEY, JSON.stringify({ priority: priority.toString(), fee: fee.toString() }));
  } catch {
    /* the page is not in a browser */
  }
}

function clearFeeFloor(): void {
  try {
    sessionStorage.removeItem(FEE_FLOOR_KEY);
  } catch {
    /* the page is not in a browser */
  }
}

async function quotedPriorityFee(): Promise<bigint> {
  try {
    const quoted = await bundler("rundler_maxPriorityFeePerGas", []);
    if (typeof quoted === "string") return BigInt(quoted);
  } catch {
    /* the floor in userOpFees covers a missing quote */
  }
  return 0n;
}

async function bundler(method: string, params: unknown[]): Promise<unknown> {
  const response = await fetch(AEVUM_BUNDLER, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = (await response.json()) as { result?: unknown; error?: { message?: string } };
  if (body.error) throw new Error(body.error.message || "The bundler rejected the UserOperation.");
  return body.result ?? null;
}
