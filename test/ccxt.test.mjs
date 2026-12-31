// node --import tsx --test test/ccxt.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { DatasourceManager } from "../src/datasource/datasource_manager.ts";

// Exercise the installed CCXT adapter locally. No exchange requests are sent.
const account = { apiKey: "example-key", apiSecret: "example-secret" };
const { binance, bybit, okx, hyperliquid } = new DatasourceManager({
  binance: [{
    ...account,
    kind: ["spot", "usds-futures", "coin-futures", "unified", "margin", "funding"],
  }],
  bybit: [{ ...account, kind: ["main"] }],
  okx: [{ ...account, passphrase: "example-passphrase", kind: ["main"] }],
  hyperliquid: [{ address: "0x" + "1".repeat(40), kind: ["main"] }],
});

function checkRequest(params, method, path, header) {
  assert.equal(params.requests.length, 1);
  const [request] = params.requests;
  assert.equal(request.method, method);
  assert.equal(new URL(request.url).pathname, path);
  if (header) assert.ok(request.header[header], "missing " + header);
}

for (const [name, path, method = "GET"] of [
  ["getSpotAccountInfoRequests", "/api/v3/account"],
  ["getUsdSFutureAccountBalanceV3Requests", "/fapi/v3/balance"],
  ["getUsdSFutureV3AccountRequests", "/fapi/v3/account"],
  ["getCoinFutureAccountBalanceRequests", "/dapi/v1/balance"],
  ["getUnifiedAccountBalanceRequests", "/papi/v1/balance"],
  ["getUnifiedV1AccountRequests", "/papi/v1/account"],
  ["getMarginAccountBalanceRequests", "/sapi/v1/margin/isolated/account"],
  ["getFundingWalletRequests", "/sapi/v1/asset/get-funding-asset", "POST"],
]) {
  test("Binance " + name, () => {
    checkRequest(binance[name](), method, path, "X-MBX-APIKEY");
  });
}

test("Bybit builds a private wallet balance request", () => {
  checkRequest(bybit.getV5AccountWalletBalance(), "GET", "/v5/account/wallet-balance", "X-BAPI-SIGN");
});

test("OKX keeps private account headers", () => {
  checkRequest(okx.getV5AccountBalance(), "GET", "/api/v5/account/balance", "OK-ACCESS-SIGN");
});

test("Hyperliquid builds a public info request", () => {
  checkRequest(hyperliquid.getInfo(), "POST", "/info");
});
