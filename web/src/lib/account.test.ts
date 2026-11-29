import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { eoaTransactionRequest, formatChainError, mentionsAa33 } from "./account";

describe("chain errors", () => {
  it("names SubscriptionIsCancelled when the RPC hides the revert", () => {
    const rpc = {
      data: "0x1bc77ade",
      details: "execution reverted",
      shortMessage: "RPC Request failed.",
    };
    const reverted = {
      name: "ContractFunctionRevertedError",
      shortMessage: 'The contract function "renewSubscription" reverted.',
      details: "execution reverted",
      data: { errorName: "SubscriptionIsCancelled", args: [] },
      cause: {
        shortMessage: "Execution reverted for an unknown reason.",
        details: "execution reverted",
        cause: rpc,
      },
    };
    const text = formatChainError(reverted);
    assert.match(text, /cancelled/i);
    assert.equal(text.includes("0x"), false);
  });

  it("keeps a wallet rejection readable", () => {
    assert.equal(formatChainError(new Error("User rejected the request.")), "The wallet request was rejected.");
  });

  it("recognizes an AA33 paymaster rejection", () => {
    assert.equal(mentionsAa33(new Error("validation reverted: [reason]: AA33 reverted")), true);
    assert.equal(mentionsAa33(new Error("The wallet request was rejected.")), false);
  });

  it("builds a plain deploy transaction with no paymaster", () => {
    const request = eoaTransactionRequest({
      from: "0xCDB8793ec57DcdcC432CA083792dE9fb78d46750",
      data: "0x60806040",
      gas: 1000n,
      maxFeePerGas: 2n,
      maxPriorityFeePerGas: 1n,
      nonce: 4n,
    });
    assert.equal(request.type, "0x2");
    assert.equal("to" in request, false);
    assert.equal("paymaster" in request, false);
    assert.equal(JSON.stringify(request).includes("8DdF5E51"), false);
  });

  it("hides a raw revert blob", () => {
    const text = formatChainError(new Error("execution reverted: 0x1bc77ade1234abcd"));
    assert.equal(text.includes("0x"), false);
  });
});
