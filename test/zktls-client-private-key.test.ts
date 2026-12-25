/**
 * Regression tests for signer.privateKey handling in ZkTLSClient.
 *
 * The example config (.config.example.yml) ships signer.privateKey as
 * "<PRIVATE_KEY>" and notes it is required only for PLAN_SELF_PAID. Before
 * the fix, a subscription user who kept the placeholder crashed with a
 * generic 71099 in _doZkTLS — after batch submission had already submitted
 * (and paid for) the tasks, orphaning them. A SELF user with a placeholder
 * or invalid key also got 71099 instead of the clear 71008, and a SELF user
 * with no key got 71008 only on the first call because planType was cached
 * before the check threw.
 *
 * Everything network-facing is stubbed: no RPC, no data service, no real
 * keys, no transactions. The key below is a well-known throwaway test key.
 */

const mockPrimusNetwork = {
  init: jest.fn(async (..._args: any[]) => "ok"),
  submitTask: jest.fn(async () => ({ taskId: "task-0" })),
  attest: jest.fn(async () => [{ taskId: "task-0", reportTxHash: "0xdef" }]),
  verifyAndPollTaskResult: jest.fn(async () => ({})),
  getAllJsonResponse: jest.fn(() => [{ ok: true }]),
  withdrawBalance: jest.fn(async () => undefined),
};

// uuid ships ESM only, which the CommonJS jest transform cannot load.
jest.mock("uuid", () => ({ v4: () => "biz-id" }));

jest.mock("@primuslabs/network-core-sdk", () => ({
  PrimusNetwork: jest.fn(() => mockPrimusNetwork),
}));

jest.mock("ethers", () => {
  const actual = jest.requireActual("ethers");
  class FakeJsonRpcProvider {
    _isProvider = true;
    async getNetwork() {
      return { chainId: 8453 };
    }
  }
  return {
    ...actual,
    ethers: {
      ...actual.ethers,
      providers: {
        ...actual.ethers.providers,
        JsonRpcProvider: FakeJsonRpcProvider,
      },
    },
  };
});

import { ZkTLSClient } from "../src/client/zktls_client";
import { DataServiceClient } from "../src/client/data_service_client";

const VALID_KEY = "0x" + "11".repeat(32);
const VALID_ADDRESS = "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A";

let plan = "PLAN_SUBSCRIPTION";
const batchSubmitTask = jest.fn(async (_b: string, _p: string, _t: string, taskCount: number) =>
  Array.from({ length: taskCount }, (_, i) => ({
    taskId: `task-${i}`,
    taskTxHash: "0xabc",
    taskAttestors: [],
    submitterAddress: "0x0000000000000000000000000000000000000001",
  })),
);
const submitTask = jest.fn(async () => ({
  taskId: "task-0",
  taskTxHash: "0xabc",
  taskAttestors: [],
  submitterAddress: "0x0000000000000000000000000000000000000001",
}));

(DataServiceClient.prototype as any).checkPayment = jest.fn(async () => ({
  projectId: "p1",
  subscriptionType: plan,
  disableOffchain: false,
}));
(DataServiceClient.prototype as any).batchSubmitTask = batchSubmitTask;
(DataServiceClient.prototype as any).submitTask = submitTask;

function makeClient(privateKey?: string) {
  return new ZkTLSClient({
    identity: { userToken: "t", projectId: "p1" },
    services: { data: { url: "https://example.invalid" } },
    blockchain: {
      network: "base",
      rpcUrl: "https://example.invalid",
      signer: privateKey === undefined ? undefined : { privateKey },
    },
  } as any);
}

const task = async () =>
  ({
    requests: [{}],
    responseResolves: [{}],
    verifyType: "HASH_COMPARISON",
  }) as any;

function params(count: number) {
  const p: any = {};
  for (let i = 0; i < count; i++) p[`t${i}`] = task;
  return p;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPrimusNetwork.init.mockResolvedValue("ok" as any);
  mockPrimusNetwork.submitTask.mockResolvedValue({ taskId: "task-0" } as any);
  mockPrimusNetwork.attest.mockResolvedValue([
    { taskId: "task-0", reportTxHash: "0xdef" },
  ] as any);
  mockPrimusNetwork.verifyAndPollTaskResult.mockResolvedValue({} as any);
  mockPrimusNetwork.getAllJsonResponse.mockReturnValue([{ ok: true }] as any);
});

describe("subscription plan", () => {
  beforeEach(() => {
    plan = "PLAN_SUBSCRIPTION";
  });

  test("placeholder key from the example config does not crash after batch submit", async () => {
    const client = makeClient("<PRIVATE_KEY>");
    await expect(client.doZkTLS(params(2))).resolves.toBeDefined();
    expect(batchSubmitTask).toHaveBeenCalledTimes(1);
    expect(mockPrimusNetwork.attest).toHaveBeenCalledTimes(2);
  });

  test("placeholder key, single task", async () => {
    const client = makeClient("<PRIVATE_KEY>");
    await expect(client.doZkTLS(params(1))).resolves.toBeDefined();
    expect(submitTask).toHaveBeenCalledTimes(1);
  });

  test.each(["", "   "])("empty key %j is treated as unset", async (key) => {
    const client = makeClient(key);
    await expect(client.doZkTLS(params(2))).resolves.toBeDefined();
    expect(batchSubmitTask).toHaveBeenCalledTimes(1);
  });

  test("no signer at all still works", async () => {
    const client = makeClient(undefined);
    await expect(client.doZkTLS(params(2))).resolves.toBeDefined();
  });

  test.each(["not-a-key", "0x1234", "0x" + "zz".repeat(32), "0x" + "00".repeat(32)])(
    "invalid key %j fails fast with 71008 before any batch submission",
    async (key) => {
      const client = makeClient(key);
      await expect(client.doZkTLS(params(2))).rejects.toMatchObject({ code: "71008" });
      expect(batchSubmitTask).not.toHaveBeenCalled();
      expect(submitTask).not.toHaveBeenCalled();
      // A second call must fail the same way, not slip past a cached plan.
      await expect(client.doZkTLS(params(2))).rejects.toMatchObject({ code: "71008" });
      expect(batchSubmitTask).not.toHaveBeenCalled();
    },
  );

  test("valid key is used as the signer wallet", async () => {
    const client = makeClient(VALID_KEY);
    await expect(client.doZkTLS(params(1))).resolves.toBeDefined();
    const wallet = mockPrimusNetwork.init.mock.calls[0][0] as any;
    expect(wallet.address).toBe(VALID_ADDRESS);
  });
});

describe("self-paid plan", () => {
  beforeEach(() => {
    plan = "PLAN_SELF_PAID";
  });

  test.each([
    ["placeholder", "<PRIVATE_KEY>"],
    ["invalid", "0x1234"],
    ["zero key", "0x" + "00".repeat(32)],
    ["empty", ""],
    ["missing", undefined],
  ])("%s key rejects with 71008 on every call, nothing submitted", async (_label, key) => {
    const client = makeClient(key as string | undefined);
    await expect(client.doZkTLS(params(1))).rejects.toMatchObject({ code: "71008" });
    await expect(client.doZkTLS(params(1))).rejects.toMatchObject({ code: "71008" });
    expect(mockPrimusNetwork.submitTask).not.toHaveBeenCalled();
    expect(batchSubmitTask).not.toHaveBeenCalled();
  });

  test("valid key runs the task", async () => {
    const client = makeClient(VALID_KEY);
    await expect(client.doZkTLS(params(1))).resolves.toBeDefined();
    expect(mockPrimusNetwork.submitTask).toHaveBeenCalledTimes(1);
    const wallet = mockPrimusNetwork.init.mock.calls[0][0] as any;
    expect(wallet.address).toBe(VALID_ADDRESS);
  });

  test("valid key without 0x prefix still works", async () => {
    const client = makeClient("11".repeat(32));
    await expect(client.doZkTLS(params(1))).resolves.toBeDefined();
  });

  test("whitespace-padded valid key is accepted", async () => {
    const client = makeClient(`  ${VALID_KEY}\n`);
    await expect(client.doZkTLS(params(1))).resolves.toBeDefined();
    const wallet = mockPrimusNetwork.init.mock.calls[0][0] as any;
    expect(wallet.address).toBe(VALID_ADDRESS);
  });
});
