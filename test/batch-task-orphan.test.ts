/**
 * Regression tests for batch-submitted task orphaning in ZkTLSClient.doZkTLS.
 *
 * On a subscription plan with more than one datasource, doZkTLS batch-submits
 * (and pays for) every task up front, then attests them one by one. Before
 * the fix, the first datasource that failed aborted the loop: the remaining
 * pre-submitted tasks were never attested, and attestations that had already
 * completed were discarded with the thrown error. One broken exchange could
 * therefore block every healthy one on every scheduler cycle, while the
 * batch was still paid for each time.
 *
 * Everything network-facing is stubbed: no RPC, no data service, no real
 * keys, no transactions. A datasource "fails" by returning request params
 * whose requests/responseResolves sizes mismatch, which _attestWithRetry
 * rejects immediately with 71001 (its only no-retry code), so no retry
 * delays are involved.
 */

const mockPrimusNetwork = {
  init: jest.fn(async (..._args: any[]) => "ok"),
  submitTask: jest.fn(async () => ({ taskId: "self-task" })),
  attest: jest.fn(async (params: any) => [
    { taskId: params.taskId, reportTxHash: "0xdef" },
  ]),
  verifyAndPollTaskResult: jest.fn(async () => ({})),
  getAllJsonResponse: jest.fn((taskId: string) => [{ taskId }]),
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
import { PoRClient } from "../src/client/por_client";
import { ClientError } from "../src/error";
import { DataServiceClient } from "../src/client/data_service_client";

const VALID_KEY = "0x" + "11".repeat(32);

let plan = "PLAN_SUBSCRIPTION";
const batchSubmitTask = jest.fn(
  async (_b: string, _p: string, _t: string, taskCount: number) =>
    Array.from({ length: taskCount }, (_, i) => ({
      taskId: `task-${i}`,
      taskTxHash: "0xabc",
      taskAttestors: [],
      submitterAddress: "0x0000000000000000000000000000000000000001",
    })),
);
const submitTask = jest.fn(async () => ({
  taskId: "task-single",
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

const goodParams = () =>
  ({
    requests: [{}],
    responseResolves: [{}],
    verifyType: "HASH_COMPARISON",
  }) as any;

// requests/responseResolves size mismatch -> immediate 71001, no retries.
const badParams = () =>
  ({
    requests: [{}, {}],
    responseResolves: [{}],
    verifyType: "HASH_COMPARISON",
  }) as any;

function params(spec: Record<string, "good" | "bad" | "skip">) {
  const p: any = {};
  for (const [key, kind] of Object.entries(spec)) {
    if (kind === "skip") p[key] = async () => undefined;
    else p[key] = jest.fn(async () => (kind === "good" ? goodParams() : badParams()));
  }
  return p;
}

function attestedTaskIds(): string[] {
  return mockPrimusNetwork.attest.mock.calls.map((c: any[]) => c[0].taskId);
}

beforeEach(() => {
  jest.clearAllMocks();
  plan = "PLAN_SUBSCRIPTION";
  mockPrimusNetwork.init.mockResolvedValue("ok" as any);
  mockPrimusNetwork.submitTask.mockResolvedValue({ taskId: "self-task" } as any);
  mockPrimusNetwork.attest.mockImplementation(async (p: any) => [
    { taskId: p.taskId, reportTxHash: "0xdef" },
  ]);
  mockPrimusNetwork.verifyAndPollTaskResult.mockResolvedValue({} as any);
  mockPrimusNetwork.getAllJsonResponse.mockImplementation((taskId: string) => [
    { taskId },
  ]);
  batchSubmitTask.mockImplementation(
    async (_b: string, _p: string, _t: string, taskCount: number) =>
      Array.from({ length: taskCount }, (_, i) => ({
        taskId: `task-${i}`,
        taskTxHash: "0xabc",
        taskAttestors: [],
        submitterAddress: "0x0000000000000000000000000000000000000001",
      })),
  );
  submitTask.mockResolvedValue({
    taskId: "task-single",
    taskTxHash: "0xabc",
    taskAttestors: [],
    submitterAddress: "0x0000000000000000000000000000000000000001",
  } as any);
});

describe("subscription plan, batch-submitted tasks", () => {
  it("attempts every pre-submitted task when the first datasource fails", async () => {
    const client = makeClient();
    const err: any = await client
      .doZkTLS(params({ binance: "bad", okx: "good", bybit: "good" }))
      .catch((e) => e);

    // All three tasks were batch-submitted (paid for) up front...
    expect(batchSubmitTask).toHaveBeenCalledTimes(1);
    expect(batchSubmitTask.mock.calls[0][3]).toBe(3);
    // ...so the two healthy ones must still be attested, not orphaned.
    expect(attestedTaskIds()).toEqual(["task-1", "task-2"]);

    // The run still fails (a partial reserve set must not look complete),
    // but completed attestations are recoverable from the error.
    expect(err.code).toBe("71015");
    expect(err.data.failures).toEqual([
      expect.objectContaining({ key: "binance", code: "71001" }),
    ]);
    expect(Object.keys(err.data.attestations).sort()).toEqual([
      "__meta__",
      "bybit",
      "okx",
    ]);
    expect(err.data.attestations.okx.private_data).toEqual([{ taskId: "task-1" }]);
    expect(err.data.attestations.__meta__).toEqual({ projectId: "p1" });
  });

  it("keeps attestations completed before a middle failure", async () => {
    const client = makeClient();
    const err: any = await client
      .doZkTLS(params({ binance: "good", okx: "bad", bybit: "good" }))
      .catch((e) => e);

    expect(attestedTaskIds()).toEqual(["task-0", "task-2"]);
    expect(err.code).toBe("71015");
    expect(err.data.failures).toEqual([
      expect.objectContaining({ key: "okx", code: "71001" }),
    ]);
    expect(err.data.attestations.binance.private_data).toEqual([
      { taskId: "task-0" },
    ]);
    expect(err.data.attestations.bybit.private_data).toEqual([
      { taskId: "task-2" },
    ]);
  });

  it("reports every failure when all datasources fail", async () => {
    const client = makeClient();
    const err: any = await client
      .doZkTLS(params({ binance: "bad", okx: "bad" }))
      .catch((e) => e);

    // Both pre-submitted tasks were attempted (init runs per datasource).
    expect(mockPrimusNetwork.init).toHaveBeenCalledTimes(2);
    expect(err.code).toBe("71015");
    expect(err.data.failures.map((f: any) => f.key)).toEqual(["binance", "okx"]);
    expect(Object.keys(err.data.attestations)).toEqual(["__meta__"]);
  });

  it("returns all attestations unchanged when every datasource succeeds", async () => {
    const client = makeClient();
    const p = params({ binance: "good", okx: "good" });
    const result = await client.doZkTLS(p);

    expect(attestedTaskIds()).toEqual(["task-0", "task-1"]);
    expect(Object.keys(result).sort()).toEqual(["__meta__", "binance", "okx"]);
    expect(result.__meta__).toEqual({ projectId: "p1" });
    // Each callback runs once to resolve/count and once inside the
    // attestation retry loop; counting must not regenerate signed params.
    expect(p.binance).toHaveBeenCalledTimes(2);
    expect(p.okx).toHaveBeenCalledTimes(2);
  });

  it("does not batch-submit when a callback throws while resolving", async () => {
    const client = makeClient();
    const p = params({ binance: "good" });
    p.okx = async () => {
      throw new Error("exchange signing failed");
    };
    await expect(client.doZkTLS(p)).rejects.toThrow("exchange signing failed");
    expect(batchSubmitTask).not.toHaveBeenCalled();
    expect(attestedTaskIds()).toEqual([]);
  });

  it("skips undefined callbacks/results when counting the batch", async () => {
    const client = makeClient();
    const p = params({ binance: "good", okx: "skip", bybit: "good" });
    p.aster = undefined;
    const result = await client.doZkTLS(p);

    expect(batchSubmitTask.mock.calls[0][3]).toBe(2);
    expect(Object.keys(result).sort()).toEqual(["__meta__", "binance", "bybit"]);
  });

  it("still rejects with 71012 when no datasource has work", async () => {
    const client = makeClient();
    await expect(client.doZkTLS(params({ binance: "skip" }))).rejects.toMatchObject({
      code: "71012",
    });
    expect(batchSubmitTask).not.toHaveBeenCalled();
  });
});

describe("single datasource", () => {
  it("rethrows the original error unwrapped", async () => {
    const client = makeClient();
    await expect(client.doZkTLS(params({ binance: "bad" }))).rejects.toMatchObject({
      code: "71001",
    });
    expect(batchSubmitTask).not.toHaveBeenCalled();
  });

  it("succeeds without a batch submission", async () => {
    const client = makeClient();
    const result = await client.doZkTLS(params({ binance: "good" }));
    expect(batchSubmitTask).not.toHaveBeenCalled();
    expect(submitTask).toHaveBeenCalledTimes(1);
    expect(result.binance.private_data).toEqual([{ taskId: "task-single" }]);
  });
});

describe("self-paid plan", () => {
  it("attempts remaining datasources after a failure and keeps partials", async () => {
    plan = "PLAN_SELF_PAID";
    const client = makeClient(VALID_KEY);
    const err: any = await client
      .doZkTLS(params({ binance: "bad", okx: "good" }))
      .catch((e) => e);

    expect(batchSubmitTask).not.toHaveBeenCalled();
    // okx was still submitted and attested instead of being blocked
    // behind the broken binance datasource (one submitTask per datasource).
    expect(mockPrimusNetwork.submitTask).toHaveBeenCalledTimes(2);
    expect(attestedTaskIds()).toEqual(["self-task"]);
    expect(err.code).toBe("71015");
    expect(err.data.failures).toEqual([
      expect.objectContaining({ key: "binance", code: "71001" }),
    ]);
    expect(err.data.attestations.okx.private_data).toEqual([
      { taskId: "self-task" },
    ]);
  });
});

describe("PoRClient.run alert reporting", () => {
  it("does not send recovered private_data in the failure alert", async () => {
    const alertTrigger = jest.fn(async () => ({}));
    (DataServiceClient.prototype as any).alertTrigger = alertTrigger;

    const client = new PoRClient({
      identity: { userToken: "t", projectId: "p1" },
      services: { data: { url: "https://example.invalid" }, zkvm: {} },
      blockchain: { network: "base", rpcUrl: "https://example.invalid" },
    } as any);
    const partial = new ClientError("71015", "failed for 1 of 2 datasources: binance", {
      failures: [{ key: "binance", code: "71001", message: "size mismatch" }],
      attestations: {
        okx: { private_data: [{ balance: "SECRET-BALANCE" }] },
        __meta__: { projectId: "p1" },
      },
    });
    (client as any).zktlsClient.doZkTLS = jest.fn(async () => {
      throw partial;
    });

    const err: any = await client.run({} as any).catch((e) => e);
    // Caller still receives the full error, attestations included.
    expect(err).toBe(partial);
    expect(err.data.attestations.okx.private_data).toEqual([
      { balance: "SECRET-BALANCE" },
    ]);
    // The alert sent to the data service reports the failure only.
    expect(alertTrigger).toHaveBeenCalledTimes(1);
    const content = (alertTrigger.mock.calls[0] as any[])[4];
    expect(content).not.toContain("SECRET-BALANCE");
    expect(content).not.toContain("attestations");
    expect(content).toContain("binance");
    expect(content).toContain("71015");
  });
});
