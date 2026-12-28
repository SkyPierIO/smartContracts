# Skypier payout script

Every two weeks this script works out what each operator and staff member has earned, and writes one Merkle tree per pool. The Safe posts the roots. The script holds no key and sends no transaction.

A separate Python program recalculates everything with a second method. **Don't post roots it doesn't confirm.**

The rules are in the Skypier spec in Notion (§2, §4 and §6). If this page and the spec disagree, the spec wins.

> **Pay data is private.** Real payroll files, dormancy lists and everything the script writes belong in the private repo, cloned **next to** this one, not inside it. The script refuses pay data inside this repo, because one `git add .` would publish it. The files in `examples/` are made up.

## Run it

You need Node 22.18 or later, Python 3 (tested with 3.11 to 3.13), and an RPC address for the chain.

```bash
cd payout
npm ci

RPC_URL=https://... node src/main.ts \
  --config config.json --payroll ../../private/payroll.json --dormancy ../../private/dormancy.json \
  --period 3 --previous ../../private/period-2 --out ../../private/period-3

python3 check/recalculate.py ../../private/period-3
```

- `--period`: the period to pay. It must be over, and its last block must be final.
- `--previous`: the folder of the last period's final run, also if there was nothing to post. Not an earlier run of this period that wasn't posted. When correcting a payout, the folder that was posted last. The report lists what changed since then. Leave it out only for the very first payout.
- `--out`: a new folder. The script never overwrites one.

**Before you run it:** changes to the payroll file and the dormancy list go through the private repo, and the other admin approves each one there. The report gives the SHA-256 of both files; `sha256sum <file>` (`shasum -a 256 <file>` on a Mac) shows whether you both have the same version.

Then:

1. Read `report.md`. "Read this before signing" lists shortfalls, top-ups, changed past amounts, staff who must get a notice first because this payout takes back what they claimed too much, overpaid people whose pay ends, and anyone or any day missing from the input files. If the Builder Pool needs money, it can give two ways to top up: choose one, never both. Do it before you post, or not at all if the report says that it can wait. After a top-up or a pause, wait until it is in a finalized block (about 20 minutes on Base), then run the script again into a new folder, with the same `--previous`.
   If the report says "Nothing from this run", the Safe must top up or the payroll file must hold more first.
   If the script stops with "nothing from this run may be posted", its folder holds only `report.md`, which says what to do. See "Fix a payout that was wrong".
2. The second admin runs both commands too, **with another RPC provider** (see "Limits" for why), and compares the roots.
   - Use another folder name, such as `period-3-second`, and don't commit it. Otherwise git refuses to pull the first admin's `period-3` later.
   - If the roots differ, look at "Read up to finalized block" in both reports first: a top-up or a claim in between can change them. Both run again, at about the same time. If they still differ, post nothing and find out why.
3. The Safe calls `setMerkleRoot` for each pool with the values in the report, **both in one transaction**. If you want to cover a shortfall, top up first, run again, and then post both. Before signing, the second admin compares what the Safe shows with their own report.
4. Once that is in a finalized block, run the script again into a new folder, with `--previous` set to the folder you just posted. The report must say "Everything was posted right". If money arrived between your run and the posting, it says "The previous folder was posted right" and gives new roots: post those too, or leave the difference to the next payout. If a value was copied wrong or a root is missing, it says that what is on-chain isn't what the folder says. Post that folder's values again.
   If the script stops because the period end was typed too late, the contract refuses the right one from then on, and the script can't check this period any more. Compare `root` and `totalCumulative` on-chain with the folder's report by hand. If one is wrong, post both again **with the late period end that is on-chain**. Then go on with step 5. The next payout puts the period end right; its report still names the late one, which is expected. Until then, the script can't correct this period: if someone can claim too much, pause `PaymentPool` and wait for it.
5. Send each person their own file from `claims/` in the posted folder, privately. Never send the whole folder, `result.json` or the report.
6. Commit the posted folder to the private repo, and only that one. The next payout needs it.

| File it writes | Holds |
| --- | --- |
| `report.md` | What to post, warnings, shortfall, overpaid accounts, changes |
| `result.json` | Everyone's amounts per period, and every proof |
| `claims/<wallet>.json` | One person's own amounts, proofs and ready-made claim. Only for people with something to claim |
| `chain.json` | The raw logs and the block they were read up to |
| `config.json`, `payroll.json`, `dormancy.json` | Exact copies of the input files |

## Fix a payout that was wrong

Correct the input file, then run the script for **the latest period that was posted**, with `--previous` set to its folder. That is also how you correct an older period: every run recalculates all periods, and the contract refuses a root for a period before the last one.

If the correction lowers what anyone can claim, the script refuses it until `PaymentPool` is paused. Until the new root is posted, people can still claim the old amount. A claim the script hasn't seen would take money that is owed to others. The order is:

1. Read the refused run's `report.md` and check that the correction is right. If it says "Give notice before you pause", do that first: **a pause also stops client payments**, so don't wait for a notice during one.
2. The Safe pauses `PaymentPool`. Wait until that is in a finalized block, then run the script again.
3. If the report asks for a top-up, the Safe adds it. Wait again, then run the script again.
4. The Safe posts the roots and unpauses, in that order, in one transaction.

The script also refuses when it can't tell: a root is on-chain, but `--previous` is missing or holds another root. If the folder that was posted is lost, pausing is the only way on, and nobody can then check what changed.

## Claim your pay

This is for the person who gets a claim file. The file is named after your wallet, and only that wallet can use it.

1. Check two things. Never send a transaction that fails either check, and never give anyone your key.
   - `transaction.to` is Skypier's PaymentPool address, from a place you already trust and not from the message the file came in.
   - `transaction.data` starts with `0x06a40d7a`. That is the contract's `claimMany`, which can only pay you. Another start is another call to the same contract, which could take USDC from you.
2. Send the transaction from your wallet, with a little ETH on the same chain for gas. With [Foundry](https://getfoundry.sh), this asks for your key without showing it:

   ```bash
   cast send --rpc-url https://... --interactive <transaction.to> --data <transaction.data>
   ```

   A wallet that lets you enter transaction data works too: use the same two values and an amount of 0.
3. `amount` arrives in USDC. It is less if you already claimed part of it.

If it fails with `InvalidProof`, a newer payout has been posted: use your newest file, which covers everything you haven't claimed yet. If you didn't get a newer one, ask Skypier: a mistake may have been corrected, so that there is nothing left to claim. `NothingToClaim` means you already have it all. `EnforcedPause` means that claims are paused: try again later.

**The file is private, the claim isn't.** Like every transaction, it shows your wallet and the amount to anyone.

## Input files

An unknown field, a missing field or an invalid value stops the script. See `examples/`.

**Config** (public): chain id, contract addresses, the block the contracts were deployed in (or an earlier one), how many blocks to ask the RPC for at a time (`logBlockRange`), and the Monday period 1 starts on.

Every run reads all blocks since `fromBlock`. Base makes a block every 2 seconds, so each period adds 604,800 blocks: 605 requests at a range of 1,000, or 61 at 10,000, plus one for each block that has an event. Use a provider's own address rather than the free public one, and the largest range it allows. If it answers that a range is too large, lower `logBlockRange`. If it answers that old state is missing, use a provider with archive data.

**Payroll file**

- `accounts`: the wallet that earns the pay, with the period it applies from. For a new wallet, add an entry. **Never edit or replace an old one:** the new wallet would then be owed all past pay again. Pay from before the change stays with the old wallet, and so does an overpayment: nothing is taken out of the new wallet's pay. So if the old wallet still works, let the new one start after all is paid back. The report warns about this. Write addresses with their capital letters, the way a wallet shows them: they hold a checksum that catches typing mistakes.
- `startDate`, `departure.date`: both are paid days.
- `departure.type`: `voluntary`, `layoff` or `for cause`.
- `terms`, `baseRates`: the full history. Each entry applies from the start of `fromPeriod` until the next entry. For a raise approved during period 2, add an entry with `"fromPeriod": 3`. Never edit an old entry, except to correct a mistake: that changes past pay.
- **Never delete someone who has left.** Enter a departure date. Deleting them takes away their past pay and gives it to others.
- `heldForOverpaid` (optional): how much of the Builder Pool's top-ups is held for accounts that have claimed too much, from a period on. The report gives the exact line, also when it must be lowered. If you forget it after a top-up, don't pay again: add the line that the earlier report gave, and run again. Never change a line for a period that has a root, except to lower a mistake in the last one: the script stops, because that can lower pay that was posted. It also stops if the amount falls between two periods without a root.
- `level`: text with three decimals, `"1.000"` to `"6.999"`. `workClass`: `Full Time`, `Full Time Flex` or `Part Time`.

**Dormancy list**: one entry per dormant day of a node, with the node id and the UTC date. The day must be over. **Keep the entries of all past periods**, because the script recalculates from period 1 every time: a list with only this period's days would pay all earlier dormant days. The report warns if entries are gone.

## How it calculates

It starts from period 1 on every run, so correcting a file also corrects past periods and the lifetime totals.

1. Read all logs up to the last finalized block. Stop if a contract's setup or an event that the previous payout read is missing, if they don't add up to what the contracts themselves report (money received and claimed, roots, each node's status and times, who is approved), or if they contain a step the contracts don't allow.
2. Count each operator account's days. A day counts if, when it ends, the account has an operational node that wasn't dormant that day.
3. Work out each period's Network Pool shares, then its Builder Pool regular pay and bonuses.
4. Add up each account's lifetime earnings. If it has claimed more than that, use what it claimed, and list the difference to recover. If nobody has ever earned anything from a pool, there is no root to post. If a root was already posted by mistake, the script makes an empty one that replaces it, because the old one would keep paying.

All money is in whole base units (0.000001 USDC). There are four roundings, all down, one per person each time. The remainders stay in the pool. After a shortfall, the remainder (a few base units) pays nobody later: otherwise one more base unit from anyone could shift it between periods and lower someone's total.

| Amount | Calculation, before rounding down |
| --- | --- |
| Network Pool share | income × counted days ÷ (14 × accounts with a counted day) |
| Regular pay | hourly rate × 8 × level × days per period (9, 7 or 5) × calendar days covered ÷ 14 |
| Regular pay in a shortfall | regular pay owed × money available ÷ all regular pay owed |
| Bonus | client money left × weight ÷ all weights, with weight = level × days per period × calendar days employed |

**Bonus in the period someone leaves:** someone who leaves voluntarily or is dismissed gets none, even if they leave on its last day. Someone laid off shares it for the days they were employed.

**Builder Pool top-ups** pay regular pay only, never bonuses. What isn't needed stays in the pool for a later shortfall. Money for an overpaid account must be held with `heldForOverpaid`. Without that line it goes to regular pay first, and the Safe would have to fund the whole payroll before the contract accepts the root.

Where the spec leaves a detail open, the script does this:

- **Several periods without a root:** a Builder Pool top-up goes to the oldest one first. This also happens when nobody could be paid in period 1. The report gives the amount that pays them all, and says which period each part is for. A top-up before period 1 counts for period 1.
- **A period end that was typed wrong:** the contract accepts any time that isn't earlier than the last one or in the future. A wrong one counts as the nearest period end that was over when the root was posted.
- **The base rate** in force applies to laid-off people too.
- **Someone who comes back** after leaving needs a new entry with a new wallet, because a wallet belongs to one entry. If they were laid off, the old entry keeps paying until its 78 weeks end.

## Limits

- **Testnet only.** It refuses every chain except Base Sepolia and a local one. For mainnet, the script must first check the Safe's signature on the files.
- **An RPC can lose events without an error.** The script notices when the contracts still show the difference, or when the previous payout read the event. What it can't notice, among events since the previous payout:
  - what happened to a node before its last registration, and older roots: the contracts no longer hold them;
  - a role that was taken and given back, or given and taken, if both events are lost;
  - an operator whose events are all lost, or a node that came and went. The contracts have no list to compare with;
  - a wrong time for the block of a payment, a top-up or a role change. Only the times of a node's steps are in the contracts.

  Any of those can change pay. Providers can drop a whole block range at once, so this is why **the second admin must use another provider**. The next run with a complete RPC shows it as a changed past amount.
- **Reading gets slower as events add up.** Every block with an event costs one request, on every run: about 13 minutes for 10,000 blocks at 80 ms each. Anyone can add such events cheaply with `fundPool`. That can't change a payout, but it can delay it. From about 1.1 million events on it stops every payout, because `chain.json` gets too large to write, until the script is changed. Solve this before mainnet.
- **A new rule must keep the old one for earlier periods.** Every run recalculates all periods, so changing a rule in place changes past pay.
- **A claim file gives a small hint about someone else.** Its proof can hold a hash of the lifetime amount of one other account, or of two if the pool has an odd number of accounts. Someone who knows such a wallet can find the amount by trying numbers, in a small team within seconds. Claims are public anyway, so this only matters for amounts not claimed yet.
- **A payout can't leave a recovery for later.** What someone claimed too much always comes out of their next pay. So if one person hasn't had the notice yet, everyone's payout waits.
- **An overpaid person whose pay has ended** pays nothing back by itself, and neither does an old wallet that earns nothing any more. The report says so; the admins and the person must settle it.
- **Network Pool leftovers and top-ups** are never shared out in the MVP.

## Tests

```bash
npm run typecheck
npm test              # hand-worked examples, input files, random histories compared with the Python check, 60 simulated operations, and top-ups checked by trying every amount
(cd .. && forge build) && npm run test:chain   # two periods and a correction against the real contracts on a local chain, a correction that needs a pause, and an RPC that loses events
```
