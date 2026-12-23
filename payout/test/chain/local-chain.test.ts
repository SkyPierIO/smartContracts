/**
 * Two payout periods and a correction against the real contracts, on a local chain (anvil). The Safe is a plain test
 * account here. Needs `forge build` first and anvil on the PATH. Expected amounts are worked out by hand.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { concat, createPublicClient, createTestClient, custom, encodeFunctionData, getAddress, http, keccak256, toFunctionSelector, parseAbi, publicActions, walletActions } from "viem";
import type { Abi, Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, sign } from "viem/accounts";
import { foundry } from "viem/chains";

import { checkAgainstContracts, readChain } from "../../src/chain.ts";
import type { RawLog } from "../../src/events.ts";
import { decodeLogs } from "../../src/events.ts";
import { parseConfig, parseDormancy, parsePayroll } from "../../src/files.ts";
import { computePayout } from "../../src/payout.ts";
import { usdc as usdcText } from "../../src/report.ts";
import type { PoolTree } from "../../src/tree.ts";
import { USDC, at, calendar, date, dormancyText, payrollText } from "../helpers.ts";

const PORT = 8555;
const RPC_URL = `http://127.0.0.1:${PORT}`;
const chain = createTestClient({ mode: "anvil", chain: foundry, transport: http(RPC_URL, { retryCount: 0 }) })
  .extend(publicActions)
  .extend(walletActions);
const folder = mkdtempSync(join(tmpdir(), "payout-chain-"));
const anvil = spawn("anvil", [
  ...["--port", String(PORT), "--timestamp", String(at(0, 10)), "--silent"],
  ...["--slots-in-an-epoch", "1"], // Finalized is then two blocks behind the latest.
]);

let safe: Address, ana: Address, ben: Address, cam: Address, client: Address, validator: Address;
let usdc: Address, token: Address, pool: Address, vpn: Address;
let deployedAt: number;
let camNode: Hex;

function artifact(name: string): { abi: Abi; bytecode: { object: Hex } } {
  return JSON.parse(readFileSync(`../out/${name}.sol/${name}.json`, "utf8"));
}

async function deploy(name: string, args: unknown[] = []): Promise<Address> {
  const { abi, bytecode } = artifact(name);
  const hash = await chain.deployContract({ abi, bytecode: bytecode.object, args, account: safe });
  return (await chain.waitForTransactionReceipt({ hash })).contractAddress as Address;
}

async function deployProxy(name: string, args: unknown[]): Promise<Address> {
  const data = encodeFunctionData({ abi: artifact(name).abi, functionName: "initialize", args });
  return deploy("ERC1967Proxy", [await deploy(name), data]);
}

/** Sends a transaction, in a block at `time` if one is given. */
async function send(
  account: Address,
  [address, name]: [Address, string],
  functionName: string,
  args: unknown[],
  time?: number,
): Promise<void> {
  if (time !== undefined) await chain.setNextBlockTimestamp({ timestamp: BigInt(time) });
  const hash = await chain.writeContract({ address, abi: artifact(name).abi, functionName, args, account });
  assert.equal((await chain.waitForTransactionReceipt({ hash })).status, "success", functionName);
}

const role = (name: string): Hex => keccak256(`0x${Buffer.from(name).toString("hex")}`);
const poolContract = (): [Address, string] => [pool, "PaymentPool"];
const vpnContract = (): [Address, string] => [vpn, "SkypierVPN"];

/** Registers a node for `operator` and has it validated. The same key gives the same node again. */
async function addNode(operator: Address, time: number, privateKey = generatePrivateKey()): Promise<Hex> {
  const { publicKey } = privateKeyToAccount(privateKey);
  const y: Hex = `0x${publicKey.slice(68)}`;
  const peerId = concat(["0x002508021221", BigInt(y) % 2n === 0n ? "0x02" : "0x03", `0x${publicKey.slice(4, 68)}`]);
  const digest = (await chain.readContract({
    address: vpn,
    abi: artifact("SkypierVPN").abi,
    functionName: "registrationDigest",
    args: [operator, peerId],
  })) as Hex;
  const signature = await sign({ hash: digest, privateKey, to: "hex" });
  const nodeId = keccak256(peerId);
  await send(operator, vpnContract(), "registerNode", [peerId, `0x${"0".repeat(40)}`, y, signature], time);
  await send(validator, vpnContract(), "validateNode", [nodeId], time + 60);
  return nodeId;
}

const balance = (account: Address) =>
  chain.readContract({
    address: usdc,
    abi: parseAbi(["function balanceOf(address) view returns (uint256)"]),
    functionName: "balanceOf",
    args: [account],
  });

/** Runs the command like an admin would. */
function payout(name: string, period: number, files: { payroll: string; dormancy: string }, extra: string[] = []) {
  const path = (file: string, text: string) => {
    writeFileSync(join(folder, file), text);
    return join(folder, file);
  };
  const config = {
    chainId: foundry.id,
    paymentPool: pool,
    skypierVPN: vpn,
    fromBlock: deployedAt,
    logBlockRange: 7,
    period1Start: "2027-01-04",
  };
  const out = join(folder, name);
  const args = [
    ...["--config", path("config.json", JSON.stringify(config))],
    ...["--payroll", path("payroll.json", files.payroll)],
    ...["--dormancy", path("dormancy.json", files.dormancy)],
    ...["--period", String(period), "--out", out, ...extra],
  ];
  const env = { ...process.env, RPC_URL };
  const { status, stdout, stderr } = spawnSync(process.execPath, ["src/main.ts", ...args], { encoding: "utf8", env });
  return { status, stdout, stderr, out };
}

/** Runs the command, expects it to work, and has the Python check confirm the result. */
function goodPayout(...args: Parameters<typeof payout>) {
  const { status, stderr, out } = payout(...args);
  assert.equal(status, 0, stderr);
  const check = spawnSync("python3", ["check/recalculate.py", out], { encoding: "utf8" });
  assert.equal(check.status, 0, check.stdout + check.stderr);
  const result = JSON.parse(readFileSync(join(out, "result.json"), "utf8"));
  return { out, result, report: readFileSync(join(out, "report.md"), "utf8") };
}

async function post({ pools }: { pools: Record<string, { tree: PoolTree }> }): Promise<void> {
  for (const name of ["network", "builder"]) {
    const { pool: id, root, totalCumulative, periodEnd } = pools[name]?.tree as PoolTree;
    await send(safe, poolContract(), "setMerkleRoot", [id, root, totalCumulative, periodEnd]);
  }
}

/** Sends the transaction in the account's own claim file, and returns what arrived in the wallet. */
async function claim({ out }: { out: string }, account: Address): Promise<bigint> {
  const { amount, transaction } = JSON.parse(readFileSync(claimFile(out, account), "utf8"));
  const had = await balance(account);
  await chain.call({ ...transaction, account }); // A dry run first, because a receipt doesn't say why it failed.
  const hash = await chain.sendTransaction({ ...transaction, account });
  assert.equal((await chain.waitForTransactionReceipt({ hash })).status, "success");
  const paid = (await balance(account)) - had;
  assert.equal(amount, `${usdcText(paid)} USDC`);
  return paid;
}

const claimFile = (out: string, account: Address) => join(out, "claims", `${getAddress(account)}.json`);

/** Moves the chain past `time` and far enough for that to be final. */
async function finalize(time: number): Promise<void> {
  await chain.setNextBlockTimestamp({ timestamp: BigInt(time) });
  await chain.mine({ blocks: 4 });
}

before(async () => {
  anvil.on("error", () => {}); // Not installed: `ready` reports it.
  await ready();
  [safe, ana, ben, cam, client, validator] = (await chain.getAddresses()) as [
    Address,
    Address,
    Address,
    Address,
    Address,
    Address,
  ];
  usdc = await deploy("MockUSDC");
  token = await deployProxy("ClientToken", [safe, ""]);
  // One unit costs 1,000 USDC here, so a payment gives 700 to the Network Pool and 300 to the Builder Pool.
  const settings = [USDC(1_000), 30 * 86_400, 12, 5 * 86_400, 7_000];
  pool = await deployProxy("PaymentPool", [safe, usdc, token, ...settings]);
  vpn = await deployProxy("SkypierVPN", [safe]);
  deployedAt = 1;
  for (const operator of [ana, ben]) await send(safe, vpnContract(), "grantRole", [role("OPERATOR_ROLE"), operator]);
  await send(safe, vpnContract(), "grantRole", [role("VALIDATOR_ROLE"), validator]);
  for (const account of [client, safe]) {
    await send(safe, [usdc, "MockUSDC"], "mint", [account, USDC(10_000)]);
    await send(account, [usdc, "MockUSDC"], "approve", [pool, USDC(10_000)]);
  }
});

async function ready(): Promise<void> {
  for (let i = 0; i < 100 && anvil.pid !== undefined; ++i) {
    if ((await chain.getBlockNumber().catch(() => undefined)) !== undefined) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("anvil didn't start: is Foundry installed and on the PATH?");
}

after(() => {
  anvil.kill();
});

test("two periods and a correction, from payments to claims", async () => {
  const none = dormancyText([]);
  const staff = (departure?: { date: string; type: string }) =>
    payrollText([{ account: cam, workClass: "Part Time", ...(departure && { departure }) }]);

  // Period 1. ANA's node is validated before it starts, BEN's on day 8. A client pays 1,000 on day 2.
  const anaNode = await addNode(ana, at(0, 12));
  await send(safe, [token, "ClientToken"], "grantRole", [role("MINTER_ROLE"), pool], at(1, 1, 0));
  await send(client, poolContract(), "payForAccess", [1, USDC(1_000), `0x${"0".repeat(40)}`], at(1, 2));
  await addNode(ben, at(1, 8));

  await finalize(at(1, 14, 86_000));
  const early = payout("early", 1, { payroll: staff(), dormancy: none });
  assert.equal(early.status, 1);
  assert.match(early.stderr, /the period ends at 2027-01-18 00:00:00 UTC/);

  // CAM is owed 160 x 1 x 5 = 800 and the Builder Pool has 300, so 500 is missing.
  await finalize(at(2, 1, 600));
  const short = goodPayout("short", 1, { payroll: staff(), dormancy: none });
  const read = JSON.parse(readFileSync(join(short.out, "chain.json"), "utf8"));
  assert.equal(read.block.number, Number((await chain.getBlock({ blockTag: "latest" })).number) - 2); // Finalized only
  assert.match(short.report, /shortfall: 500\.000000 USDC/);
  assert.equal(short.result.pools.builder.total, String(USDC(300)));

  // The Safe adds it before the first root is posted, and runs the script again.
  await send(safe, poolContract(), "fundPool", [1, USDC(500)]);
  await finalize(at(2, 1, 1_200));
  const first = goodPayout("first", 1, { payroll: staff(), dormancy: none });
  await post(first.result);
  // Someone else who gets hold of ANA's file can't use it.
  const { transaction } = JSON.parse(readFileSync(claimFile(first.out, ana), "utf8"));
  await assert.rejects(chain.call({ ...transaction, account: ben }), new RegExp(toFunctionSelector("InvalidProof()")));
  assert.equal(await claim(first, ana), USDC(350)); // 700 / 2, all 14 days
  assert.equal(await claim(first, ben), USDC(175)); // 700 / 2 x 7 / 14
  assert.equal(await claim(first, cam), USDC(800));

  // Period 2. A client pays 1,000. BEN gives up the role on day 3. ANA is dormant on days 5 and 6. CAM leaves on day 5.
  await send(client, poolContract(), "payForAccess", [1, USDC(1_000), `0x${"0".repeat(40)}`], at(2, 2));
  await send(ben, vpnContract(), "renounceRole", [role("OPERATOR_ROLE"), ben], at(2, 3));
  const dormant = [5, 6].map((day) => ({ nodeId: anaNode, date: date(2, day) }));
  await finalize(at(3, 1, 600));
  const files = { payroll: staff({ date: date(2, 5), type: "voluntary" }), dormancy: dormancyText(dormant) };
  const second = goodPayout("second", 2, files, ["--previous", first.out]);
  assert.doesNotMatch(second.report, /doesn't match|already paid have changed/);
  await post(second.result);
  assert.equal(await claim(second, ana), USDC(300)); // 350 x 12 / 14
  assert.equal(await claim(second, ben), USDC(50)); // 350 x 2 / 14
  assert.equal(await claim(second, cam), 285_714_285n); // 800 x 5 / 14, rounded down

  // Correction. ANA was also dormant on days 1 to 7 of period 1: she earned 475 but has claimed 650.
  // CAM really left on day 6: 800 x 6 / 14 is more than the 300 the pool has, so he gets 300.
  await finalize(at(3, 1, 1_200));
  const more = [1, 2, 3, 4, 5, 6, 7].map((day) => ({ nodeId: anaNode, date: date(1, day) }));
  const fixed = { payroll: staff({ date: date(2, 6), type: "voluntary" }), dormancy: dormancyText([...dormant, ...more]) };
  const third = goodPayout("third", 2, fixed, ["--previous", second.out]);
  assert.match(third.report, new RegExp(`${ana} \\| 650.000000 \\| 475.000000 \\| 175.000000`, "i"));
  assert.match(third.report, /already paid have changed/);
  await post(third.result);
  assert.equal(existsSync(claimFile(third.out, ana)), false);
  const { pool: id, claims } = third.result.pools.network.tree;
  const { cumulativeAmount, proof } = claims.find((c: { account: Address }) => c.account === getAddress(ana));
  const direct = { address: pool, abi: artifact("PaymentPool").abi, functionName: "claim", account: ana };
  await assert.rejects(chain.simulateContract({ ...direct, args: [id, cumulativeAmount, proof] }), /NothingToClaim/);
  assert.equal(await claim(third, cam), 14_285_715n); // 300 - 285.714285

  // The same run again gives the same roots.
  await finalize(at(3, 1, 1_800));
  const again = goodPayout("again", 2, fixed, ["--previous", third.out]);
  assert.deepEqual(again.result.pools.network.tree, third.result.pools.network.tree);
  assert.deepEqual(again.result.pools.builder.tree, third.result.pools.builder.tree);
});

test("the command stops when it can't trust what it reads", async () => {
  const files = { payroll: payrollText([]), dormancy: dormancyText([]) };
  const existing = payout("first", 1, files);
  assert.match(existing.stderr, /EEXIST/);

  // Starting after the first payment misses events, and the contract's own numbers show it.
  const start = deployedAt;
  deployedAt = Number(await chain.getBlockNumber({ cacheTime: 0 })) - 3;
  const incomplete = payout("incomplete", 1, files);
  deployedAt = start;
  assert.equal(incomplete.status, 1);
  assert.match(incomplete.stderr, /the events give 0, the contract says/);
});

test("an RPC that loses one log never changes a payout unnoticed", async () => {
  // Period 3, after the first test's payments, claims, roots and a role given up. CAM runs a node on days 2 to 7. BEN is
  // approved again, and ANA's second node stops and starts.
  const role3 = (account: Address, day: number) =>
    send(safe, vpnContract(), "grantRole", [role("OPERATOR_ROLE"), account], at(3, day));
  await role3(cam, 2);
  camNode = await addNode(cam, at(3, 2, 50_000));
  await send(client, poolContract(), "payForAccess", [1, USDC(1_000), `0x${"0".repeat(40)}`], at(3, 3));
  const key = generatePrivateKey();
  const second = await addNode(ana, at(3, 4), key);
  await send(ana, vpnContract(), "deactivateNode", [second], at(3, 5));
  await addNode(ana, at(3, 6), key);
  await send(cam, vpnContract(), "deactivateNode", [camNode], at(3, 8));
  await role3(ben, 9);
  await finalize(at(4, 1, 600));
  const files3 = { payroll: payrollText([]), dormancy: dormancyText([]) };
  const base = goodPayout("complete", 3, files3, ["--previous", join(folder, "third")]);
  assert.deepEqual(
    base.result.periods[2].network.accounts.map((a: { days: number }) => a.days).toSorted((a: number, b: number) => a - b),
    [6, 6, 14], // CAM days 2 to 7, BEN days 9 to 14, ANA all
  );
  const read = (file: string) => readFileSync(join(base.out, file), "utf8");
  const config = parseConfig(read("config.json"));
  const files = [parsePayroll(read("payroll.json"), calendar), parseDormancy(read("dormancy.json"))] as const;
  const { block, logs } = JSON.parse(read("chain.json")) as { block: { number: number }; logs: RawLog[] };

  /** The two roots when the RPC leaves out `lost`, or why the script stopped. */
  const payoutWithout = async (lost: RawLog | undefined): Promise<string> => {
    const request = async ({ method, params }: { method: string; params?: unknown }) => {
      if (method === "eth_getBlockByNumber" && (params as unknown[])[0] === "finalized") {
        params = [`0x${block.number.toString(16)}`, false];
      }
      const answer = await chain.request({ method, params } as Parameters<typeof chain.request>[0]);
      if (method !== "eth_getLogs") return answer;
      return (answer as unknown as { blockNumber: Hex; logIndex: Hex }[]).filter(
        (log) => Number(log.blockNumber) !== lost?.blockNumber || Number(log.logIndex) !== lost.logIndex,
      );
    };
    const client = createPublicClient({ transport: custom({ request }) });
    try {
      const events = decodeLogs((await readChain(client, config, calendar.endTime(3))).logs, config);
      const { pools } = computePayout(events, ...files, calendar, 3);
      await checkAgainstContracts(client, config, block.number, events, pools);
      return `${pools.network.tree?.root} ${pools.builder.tree?.root}`;
    } catch (error) {
      return `stopped: ${(error as Error).message}`;
    }
  };

  const right = `${base.result.pools.network.tree.root} ${base.result.pools.builder.tree.root}`;
  assert.equal(await payoutWithout(undefined), right);
  let stopped = 0;
  for (const log of logs) {
    const answer = await payoutWithout(log);
    if (answer.startsWith("stopped: ")) ++stopped;
    else assert.equal(answer, right, `log ${log.logIndex} of block ${log.blockNumber} was lost unnoticed`);
  }
  assert.ok(stopped >= 20, `only ${stopped} of ${logs.length} lost logs were noticed`);
});

test("a correction that lowers an amount is refused until PaymentPool is paused", async () => {
  // Period 3 shares 700: a full share is 233.333333. CAM earned 6/14 of it, 100, but was really dormant on all his days.
  const files = { payroll: payrollText([]), dormancy: dormancyText([]) };
  const previous = join(folder, "complete");
  await post(JSON.parse(readFileSync(join(previous, "result.json"), "utf8")));
  await finalize(at(4, 1, 1_200));
  const days = [2, 3, 4, 5, 6, 7].map((day) => ({ nodeId: camNode, date: date(3, day) }));
  const fixed = { ...files, dormancy: dormancyText(days) };
  const refused = payout("refused", 3, fixed, ["--previous", previous]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /nothing from this run may be posted/);
  assert.deepEqual(readdirSync(refused.out), ["report.md"]);
  assert.match(readFileSync(join(refused.out, "report.md"), "utf8"), /Post nothing yet\.\*\* This payout lowers what \S+ can claim/);

  // Without the previous folder, nobody can tell. The same for a folder that isn't the one that was posted.
  for (const [name, flags, reason] of [
    ["no-folder", [], /no `--previous` folder was given/],
    ["other-folder", ["--previous", join(folder, "third")], /isn't the one in the `--previous` folder/],
  ] as const) {
    const run = payout(name, 3, files, [...flags]);
    assert.equal(run.status, 1, name);
    assert.match(readFileSync(join(run.out, "report.md"), "utf8"), reason);
  }

  // A pause that isn't final yet doesn't count. Once it is, the same correction is accepted.
  await send(safe, poolContract(), "pause", []);
  assert.equal(payout("too-early", 3, fixed, ["--previous", previous]).status, 1);
  await finalize(at(4, 1, 1_800));
  const unclaimed = goodPayout("unclaimed", 3, fixed, ["--previous", previous]);
  assert.match(unclaimed.report, /It was calculated while PaymentPool was paused/);

  // Say CAM's claim of the 100 landed just before the pause: the run after it takes that into account.
  await send(safe, poolContract(), "unpause", []);
  assert.equal(await claim({ out: previous }, cam), USDC(100));
  await send(safe, poolContract(), "pause", []);
  await finalize(at(4, 1, 2_400));
  const correction = goodPayout("correction", 3, fixed, ["--previous", previous]);
  assert.match(correction.report, new RegExp(`${cam} \\| 100.000000 \\| 0.000000 \\| 100.000000`, "i"));
  await post(correction.result);
  await send(safe, poolContract(), "unpause", []);
  // Now two accounts share the 700: ANA gets 350 and BEN 6/14 of 350. Both can claim it in full. This list has none of
  // ANA's dormant days in periods 1 and 2, so she earned 350 in each period and has claimed 650.
  assert.equal(await claim(correction, ana), USDC(3 * 350 - 650));
  assert.equal(await claim(correction, ben), USDC(150));
});
