/** The report both admins read before they sign. */
import type { Address } from "viem";

import { lastPaidDay, sum } from "./builder.ts";
import type { Calendar } from "./calendar.ts";
import { formatDay, formatTime } from "./calendar.ts";
import type { ChainData, PostedRoot } from "./chain.ts";
import type { PoolName } from "./events.ts";
import { POOLS } from "./events.ts";
import type { Config, Person, Wallet } from "./files.ts";
import { loweredList } from "./pause.ts";
import type { BuilderTopUp, Cover, Overpaid, Payout, PeriodResult, TopUp } from "./payout.ts";
import type { Changes } from "./previous.ts";
import type { PoolTree } from "./tree.ts";

export type ReportInput = {
  period: number;
  calendar: Calendar;
  config: Config;
  block: ChainData["block"];
  fileHashes: { payroll: string; dormancy: string };
  payout: Payout;
  /** How many people have something to claim, so how many files there are in `claims/`. */
  claimFiles: number;
  /** The roots on-chain now, and the end of the period each covers. */
  posted: Record<PoolName, PostedRoot | undefined>;
  /** Whether PaymentPool was paused at `block`. */
  paused: boolean;
  /** Set if this payout may only be calculated while PaymentPool is paused, and it wasn't: why. */
  pauseFirst: string | undefined;
  topUp: BuilderTopUp;
  overpaid: Overpaid[];
  /** Everyone in the payroll file, past and present. */
  people: Person[];
  /** Undefined if no previous payout was given. */
  changes: Changes | undefined;
};

export const TITLES: Record<PoolName, string> = { network: "Network Pool", builder: "Builder Pool" };
const POOL_NAMES = ["network", "builder"] as const;

export function writeReport(input: ReportInput): string {
  const { period, calendar, config, block, fileHashes, payout } = input;
  return [
    `# Payout report: period ${period}`,
    "**Private: this report holds pay data.** Don't put it in the public repo.",
    list([
      `Period: ${formatDay(calendar.startDay(period))} to ${formatDay(calendar.lastDay(period))}, both days included (UTC)`,
      `Chain ${config.chainId}, PaymentPool ${config.paymentPool}, SkypierVPN ${config.skypierVPN}`,
      `Read up to finalized block ${block.number} (${block.hash}), ${formatTime(block.time)}`,
      `Payroll file, SHA-256: ${fileHashes.payroll}`,
      `Dormancy list, SHA-256: ${fileHashes.dormancy}`,
    ]),
    "## Read this before signing",
    list(warnings(input), "Nothing unusual found."),
    "## What the Safe posts",
    ...(input.pauseFirst === undefined ? toPostAndAfter(input) : ["**Nothing from this run.**"]),
    "## Overpaid accounts",
    ...overpaidSection(input.overpaid),
    ...periodSections(input),
    "## Changes since the previous payout",
    changesSection(input),
    "## Lifetime totals",
    ...POOL_NAMES.flatMap((name) => [
      `### ${TITLES[name]}`,
      table(
        ["Account", "Earned", "Already claimed", "In the tree"],
        payout.pools[name].accounts.map((a) => [a.account, usdc(a.earned), usdc(a.claimed), usdc(a.cumulative)]),
      ),
    ]),
  ].join("\n\n") + "\n";
}

export function warnings({ calendar, payout, posted, paused, pauseFirst, topUp, overpaid, people, changes }: ReportInput): string[] {
  const found: string[] = [];
  const before = [
    ...payout.pools.builder.accounts.filter((a) => a.claimed > 0n).map((a) => a.account),
    ...(changes?.staffAccounts ?? []),
  ];
  const staffAccounts = people.flatMap((p) => p.accounts.map((a) => a.account));
  const missing = [...new Set(before)].filter((account) => !staffAccounts.includes(account));
  if (missing.length > 0) {
    found.push(
      `**Stop:** ${missing.join(", ")} was in the payroll file or was paid before, but isn't in the file now. That ` +
        "erases their past pay and gives it to others. If they left, put them back with a departure date. If they have a new wallet, " +
        "keep the old one and add the new one with the period it starts in. Go on only if they should never have been " +
        "in the file.",
    );
  }
  if (changes !== undefined && changes.dormantDaysGone.length > 0) {
    const [firstDay] = changes.dormantDaysGone.toSorted();
    found.push(
      `**Stop:** ${changes.dormantDaysGone.length} dormant day(s) of the previous dormancy list are gone, the earliest: ` +
        `${firstDay}. Those days would now be paid. The list must keep every past day, not only this period's. Go on only ` +
        "if each one was a mistake. They are listed below.",
    );
  }
  const takenFrom = overpaid.filter((a) => a.pool === "builder" && a.taken > 0n);
  const takesBack =
    `this payout takes back what staff claimed too much: ${takenFrom.map((a) => `${usdc(a.taken)} USDC from ${a.account}`).join(", ")}. ` +
    "Each of them must first get the notice the law requires. ";
  if (pauseFirst !== undefined) {
    // Top-ups are left out, because the amounts can still change until the pause.
    return [
      ...found,
      `**Post nothing yet.** ${pauseFirst} To go on with this run, first check that the changes below are right. Then pause ` +
        'PaymentPool, and run the script again once "Read up to finalized block" above shows a time after the pause. ' +
        "Someone could still claim under the root on-chain now, and this run wouldn't know. Pausing also stops client " +
        "payments.",
      ...(takenFrom.length > 0
        ? [
            `**Give notice before you pause:** as calculated now, ${takesBack}Waiting for that during a pause would stop client ` +
              "payments and claims all that time. Until the pause, people can still claim amounts that are too high: the next " +
              "report names anyone who did.",
          ]
        : []),
    ];
  }
  const current = payout.periods.at(-1);
  if (current !== undefined && current.builder.shortfall > 0n) {
    const { shortfall, owed, available, held } = current.builder;
    found.push(
      `Builder Pool shortfall: ${usdc(shortfall)} USDC. Regular pay owed is ${usdc(owed)}, the pool has ` +
        `${usdc(available)} for it${held > 0n ? `, besides ${usdc(held)} held for overpaid accounts` : ""}. ` +
        "As calculated here, everyone gets the same percentage and there are no bonuses." +
        (topUp.regularPay === undefined
          ? " This period's first root is already posted, so a top-up now counts for the period it arrives in and " +
            "doesn't change this."
          : ""),
    );
  }
  found.push(...builderMoney(topUp, payout));
  for (const name of POOL_NAMES) {
    const pool = payout.pools[name];
    const root = posted[name];
    if (name === "network" && pool.topUpNeeded > 0n) {
      found.push(
        `${TITLES[name]}: the contract will refuse this root until the Safe adds money for accounts that have claimed ` +
          "more than they earned. First check that the overpaid accounts below are right. Then " +
          `${addMoney(name, pool.topUpNeeded)}. Run the script again once the payment is in a finalized block.`,
      );
    }
    if (root !== undefined && calendar.startTime(calendar.periodOfTime(root.periodEnd)) !== root.periodEnd) {
      found.push(
        `${TITLES[name]}: the root on-chain was posted with ${formatTime(root.periodEnd)}, which is not the end of ` +
          "a period.",
      );
    }
    if (changes !== undefined && root === undefined && changes.toPost[name] !== undefined) {
      found.push(
        `${TITLES[name]}: no root is on-chain yet, but the previous payout folder has one to post. That is right if you ran ` +
          "the script again before posting, for example after a top-up. If the Safe did post it, wait until that is in a " +
          "finalized block, and run the script again.",
      );
    } else if (changes !== undefined && root !== undefined && !sameRoot(changes.toPost[name], root)) {
      const onChain = `root ${root.root}, totalCumulative ${root.total}, periodEnd ${root.periodEnd}`;
      found.push(
        `${TITLES[name]}: what is posted on-chain (${onChain}) isn't what the previous payout folder ` +
          "says to post. Either it was posted wrong, or this is the wrong folder and the list of changes below may be " +
          "wrong too.",
      );
    }
  }
  if (changes === undefined) {
    found.push(
      posted.network !== undefined || posted.builder !== undefined
        ? "**Stop:** a root is already on-chain but no previous payout folder was given. So this report can't show that " +
            "someone is missing from the payroll file, that a file changed or that an amount goes down. Give the folder " +
            "that was posted last. Go on only if it is lost, and keep PaymentPool paused until these roots are posted."
        : "No previous payout folder was given, which is right only for the very first payout. If an earlier period had a " +
            "run, give its folder, also if nothing was posted. Without it, this report can't show that someone is missing " +
            "from the payroll file or that a file changed.",
    );
  }
  if (changes !== undefined && changes.pastAmounts.length > 0) {
    found.push("Amounts that the previous payout gave for its periods have changed. Check each one below.");
  }
  if (changes !== undefined && changes.lowered.length > 0) {
    found.push(
      `This payout lowers ${loweredList(changes)}. It was calculated while PaymentPool was paused, so no claim is ` +
        "missed. **Keep it paused until these roots are posted.** If you unpause first, don't post them: pause and run the " +
        "script again.",
    );
  }
  if (paused) {
    found.push(
      "PaymentPool is paused: clients can't pay and nobody can claim. If that was only for this payout, unpause it in " +
        "the same Safe transaction as the roots, after them.",
    );
  }
  if (takenFrom.length > 0) {
    found.push(
      `**Give notice before you post:** ${takesBack}If someone hasn't had it, ` +
        (paused
          ? "don't post. If PaymentPool is paused only for this payout, unpause it, and once they have had the notice, pause " +
            "and run the script again."
          : "wait with the posting."),
    );
  }
  const nextPeriod = payout.periods.length + 1;
  const nextPay: Address[] = []; // Overpaid staff wallets that still get pay after this payout.
  for (const { account, toRecover } of overpaid.filter((a) => a.pool === "builder" && a.toRecover > 0n)) {
    const person = people.find((p) => p.accounts.some((a) => a.account === account));
    const lastDay = person === undefined ? -Infinity : lastPaidDay(person);
    const next = person && replacement(person, account);
    const left = `${account} still has ${usdc(toRecover)} USDC to recover`;
    if (next !== undefined && calendar.startDay(next.fromPeriod) <= lastDay) {
      const { fromPeriod } = next;
      if (fromPeriod > nextPeriod) nextPay.push(account);
      found.push(
        `**Check when the new wallet starts:** ${left}. From period ` +
          `${fromPeriod} on this person's pay goes to ${next.account}, and nothing is taken out of that, so what is left by then won't ` +
          `come back by itself. If the old wallet still works and period ${fromPeriod} has no root yet, let the new one start ` +
          "after all is paid back: change its `fromPeriod` and run the script again. Otherwise agree with the other admin and " +
          "the person how to settle it.",
      );
      continue;
    }
    if (lastDay >= calendar.startDay(nextPeriod)) nextPay.push(account);
    if (lastDay === Infinity) continue;
    found.push(
      `**Settle this with the person:** ${left}, but ` +
        (person === undefined
          ? "it isn't in the payroll file, so no pay goes to it. That"
          : `the last paid day ${lastDay < calendar.startDay(nextPeriod) ? "was" : "is"} ${formatDay(lastDay)}. What is left after that`) +
        " won't come back by itself. Agree with the other admin and the person how to settle it.",
    );
  }
  if (nextPay.length > 0) {
    found.push(
      `${nextPay.join(", ")} claimed more than was earned. Before the difference comes out of their next pay, give them the ` +
        "notice the law requires.",
    );
  }
  return found;
}

/** The wallet that takes over from `account` for good, or undefined if its owner's pay still goes to it in the end. */
function replacement({ accounts }: Person, account: Address): Wallet | undefined {
  return accounts[accounts.findLastIndex((a) => a.account === account) + 1];
}

/** What to do about overpaid accounts and unpaid regular pay in the Builder Pool. */
function builderMoney({ overpaid: cover, regularPay }: BuilderTopUp, payout: Payout): string[] {
  const found: string[] = [];
  const line = ({ hold }: TopUp) =>
    hold &&
    `end \`heldForOverpaid\` in the payroll file with \`{ "fromPeriod": ${hold.fromPeriod}, "usdc": ` +
      `"${usdc(hold.amount).replaceAll(",", "")}" }\`, in place of any entry for that period or later`;
  const again = "Run the script again once the payment is in a finalized block.";
  // Once this period has a root, new money pays nobody in it any more, and a line for it would change its pay.
  const when = ({ hold, tooLow, morePay }: Cover) => {
    const forLater = morePay === 0n && (hold === undefined || hold.fromPeriod > payout.periods.length);
    if (tooLow || morePay > 0n) {
      return (
        `**Do the following before ${forLater ? "the next payout" : "you post"}.** ` +
        (tooLow
          ? "Otherwise the next payout also spends the top-ups that are there for this, and the Safe would have to add them again."
          : `It also gives ${usdc(morePay)} USDC more regular pay now. If you post without that, these people don't get it later.`)
      );
    }
    if (forLater) return "The Safe can add it now or then.";
    return (
      "**Either do the following before you post, or post now and do none of it:** the next report then gives the amount " +
      "and the line. Never post first and do it after that."
    );
  };
  if (cover !== undefined && cover.amount > 0n) {
    found.push(
      (payout.pools.builder.topUpNeeded > 0n
        ? "Builder Pool: the contract will refuse this root until the Safe adds money for accounts that have claimed more " +
          "than they earned. " +
          (cover.morePay > 0n ? `That also gives ${usdc(cover.morePay)} USDC more regular pay now. ` : "")
        : "Builder Pool: accounts have claimed more than they earned. Client money covers that for now, so the contract " +
          `accepts this root, but the next payout spends that money. ${when(cover)} `) +
        `First check that the overpaid accounts below are right. Then ${addMoney("builder", cover.amount)}` +
        (cover.hold === undefined
          ? `. ${again}`
          : `, and ${line(cover)}. Without that line, the money goes to regular pay first. If the Safe has already added ` +
            "money for this and only the line was forgotten, don't pay again: add the line that the earlier report gave, " +
            `and run the script again. ${again}`),
    );
  } else if (cover?.tooLow) {
    found.push(
      `Builder Pool: the payroll file must hold ${usdc(cover.hold?.amount ?? 0n)} USDC for overpaid accounts, but it holds ` +
        "less for the next payout. That would spend the money on regular pay, and the Safe would have to add it again. So " +
        `${line(cover)}, and run the script again.`,
    );
  } else if (cover !== undefined) {
    found.push(
      `Builder Pool: the payroll file holds more for overpaid accounts than the ${usdc(cover.hold?.amount ?? 0n)} USDC they ` +
        `need. To free the rest for ${cover.morePay > 0n ? `${usdc(cover.morePay)} USDC more regular pay now` : "a later shortfall"}, ` +
        `${line(cover)}, and run the script again.` +
        (cover.morePay > 0n ? " **If you post without that, these people don't get it later.**" : ""),
    );
  }
  if (regularPay !== undefined) {
    const { amount, hold, parts } = regularPay;
    const sums = parts.map((p) => `${usdc(p.amount)} for period ${p.period}`);
    const rest = amount - sum(parts.map((p) => p.amount));
    if (rest > 0n) sums.push(`${usdc(rest)} for overpaid accounts`);
    const steps = [
      ...(amount > 0n ? [`${addMoney("builder", amount)} before you post the root`] : []),
      ...(hold === undefined ? [] : [line(regularPay)]),
    ].join(", and ");
    found.push(
      (amount > 0n
        ? `To pay regular pay in full, the Safe can add ${usdc(amount)} USDC (${sums.join(", ")}): ${steps}. ${again}`
        : `To pay regular pay in full, the pool has enough top-ups: ${steps}. Then run the script again.`) +
        (cover === undefined ? "" : " **Do this instead of the step above, not as well:** it covers the overpaid accounts too."),
    );
  }
  return found;
}

/** What the Safe does to add money, in the order it must do it. */
function addMoney(name: PoolName, amount: bigint): string {
  return (
    `approve PaymentPool to spend ${amount} base units of USDC (${usdc(amount)} USDC), then call fundPool with ` +
    `pool ${POOLS[name]} and ${amount} base units`
  );
}

/** What must be put right before any root of this run may be posted, or undefined. */
export function notYet({ payout, topUp, posted }: Pick<ReportInput, "payout" | "topUp" | "posted">): string | undefined {
  // This goes for both pools: posting one root alone would leave no previous folder that matches both.
  if (POOL_NAMES.some((name) => payout.pools[name].topUpNeeded > 0n)) return "The Safe must top up first";
  // A line that is too high doesn't stop the payout: a tiny top-up from anyone makes it a little too high.
  // Once everything is posted, the line matters for the next payout, not for this one.
  if (topUp.overpaid?.amount === 0n && topUp.overpaid.tooLow && !allPosted(payout, posted)) return "`heldForOverpaid` in the payroll file must be raised first";
  return undefined;
}

function toPostAndAfter(input: ReportInput): string[] {
  const { period, payout, posted, paused, changes, claimFiles } = input;
  const pools = POOL_NAMES.map((name) =>
    isPosted(payout.pools[name].tree, posted[name])
      ? `**${TITLES[name]}: post nothing.** The root on-chain is this one, with the right total and period end.`
      : toPost(name, payout, posted[name]),
  );
  // Money can arrive after the run whose roots were posted. That posting is still right. A changed file is a correction.
  const onlyMoneyArrived =
    changes !== undefined &&
    changes.files.length === 0 &&
    changes.lowered.length === 0 &&
    changes.coveredThrough >= period &&
    POOL_NAMES.some((name) => posted[name] !== undefined) &&
    POOL_NAMES.every((name) => sameRoot(changes.toPost[name], posted[name]));
  const postedRight = `**The previous folder was posted right**, so its claim files can be sent${paused ? " once PaymentPool is unpaused" : ""}.`;
  const reason = notYet(input);
  if (reason !== undefined) {
    return [
      ...(onlyMoneyArrived ? [postedRight] : []),
      `**Nothing from this run.** ${reason}, see above. Then run the script again: the roots can change.`,
    ];
  }
  if (allPosted(payout, posted)) {
    return [
      ...pools,
      `Everything was posted right. ${paused ? "Once PaymentPool is unpaused," : "Now"} send each person their own file from ` +
        "`claims/` in the folder that was posted, privately. Never send anyone `result.json`, this report or someone " +
        "else's file.",
    ];
  }
  if (POOL_NAMES.every((name) => payout.pools[name].tree === undefined)) return pools;
  return [
    ...(onlyMoneyArrived
      ? [
          `${postedRight} ` +
            'Since then, amounts have changed: see "Changes since the previous payout". The roots below are new. You can ' +
            "post them now, or leave it: the next payout adds the difference.",
        ]
      : []),
    ...pools,
    ...(paused
      ? [
          "**Then `unpause`**, last in the same Safe transaction, if PaymentPool was paused only for this payout. Nobody can " +
            "claim before that, also if you leave the roots as they are.",
        ]
      : []),
    "## After posting",
    list([
      "Once it is in a finalized block, run the script again into a new folder, with this one as `--previous`, to check " +
        "that every value was posted right.",
      `Then send each person their own file from \`claims/\` in this folder, privately (${claimFiles} in all). ` +
        "Never send anyone `result.json`, this report or someone else's file.",
    ]),
  ];
}

/** Every root this run gives is on-chain already. */
function allPosted(payout: Payout, posted: ReportInput["posted"]): boolean {
  const trees = POOL_NAMES.filter((name) => payout.pools[name].tree !== undefined);
  return trees.length > 0 && trees.every((name) => isPosted(payout.pools[name].tree, posted[name]));
}

function isPosted(tree: PoolTree | undefined, root: PostedRoot | undefined): boolean {
  return (
    tree !== undefined &&
    tree.root === root?.root &&
    tree.totalCumulative === root.total &&
    tree.periodEnd === root.periodEnd
  );
}

function sameRoot(expected: PostedRoot | undefined, root: PostedRoot | undefined): boolean {
  return expected?.root === root?.root && expected?.total === root?.total && expected?.periodEnd === root?.periodEnd;
}

function toPost(name: PoolName, payout: Payout, root: PostedRoot | undefined): string {
  const { tree } = payout.pools[name];
  if (tree === undefined) {
    return `**${TITLES[name]}: post nothing.** Nobody has earned anything from this pool yet.`;
  }
  const isEmpty = payout.pools[name].accounts.length === 0;
  return [
    ...(isEmpty
      ? [
          `${TITLES[name]}: nobody has earned anything now. ` +
            (tree.root === root?.root
              ? "The root on-chain pays nobody either. This is the same one, with the right total and period end."
              : "This root replaces the one on-chain, which still lets people claim."),
        ]
      : []),
    `**${TITLES[name]}**: \`setMerkleRoot\` with`,
    table(
      ["Argument", "Value"],
      [
        ["pool", String(tree.pool)],
        ["root", tree.root],
        ["totalCumulative", `${tree.totalCumulative} (${usdc(tree.totalCumulative)} USDC)`],
        ["periodEnd", `${tree.periodEnd} (${formatTime(tree.periodEnd)})`],
      ],
    ),
  ].join("\n\n");
}

function overpaidSection(overpaid: Overpaid[]): string[] {
  return [
    table(
      ["Pool", "Account", "Claimed", "Right amount", "Taken from this payout", "Still to recover"],
      overpaid.map((a) => [TITLES[a.pool], a.account, usdc(a.claimed), usdc(a.earned), usdc(a.taken), usdc(a.toRecover)]),
      "None.",
    ),
    ...(overpaid.some((a) => a.toRecover > 0n)
      ? [
          "What is still to recover comes out of later pay to the same wallet. If that wallet earns nothing any more, it won't " +
            "come back by itself: agree with the other admin and the person how to settle it.",
        ]
      : []),
  ];
}

/** The period being paid, and earlier ones the previous payout didn't cover: no report has shown those amounts yet. */
function periodSections({ period, payout, changes }: ReportInput): string[] {
  const from = Math.min(period, (changes?.coveredThrough ?? 0) + 1);
  return payout.periods.filter((p) => p.period >= from).flatMap(periodSection);
}

function periodSection({ period, network, builder }: PeriodResult): string[] {
  return [
    `## Network Pool, period ${period}`,
    `Income: ${usdc(network.income)} USDC, shared by ${network.accounts.length} operator account(s).`,
    table(
      ["Account", "Counted days", "Earned"],
      network.accounts.map((a) => [a.account, `${a.days} of 14`, usdc(a.share)]),
    ),
    `## Builder Pool, period ${period}`,
    list([
      `Available: ${usdc(builder.available)} USDC`,
      `Regular pay owed: ${usdc(builder.owed)} USDC`,
      `Shortfall: ${usdc(builder.shortfall)} USDC`,
      `Client money left for the next period: ${usdc(builder.left)} USDC`,
      `Top-ups not spent: ${usdc(builder.topUpsLeft)} USDC, of which ${usdc(builder.held)} is held for overpaid accounts`,
    ]),
    table(
      ["Account", "Regular pay owed", "Regular pay", "Bonus"],
      builder.people.map((p) => [p.account, usdc(p.owed), usdc(p.regular), usdc(p.bonus)]),
    ),
  ];
}

function changesSection({ changes }: ReportInput): string {
  if (changes === undefined) return "No previous payout was given.";
  return [
    list(changes.files, "The payroll file and the dormancy list say the same as last time."),
    "Amounts that the previous payout gave for its periods, and that are different now:",
    table(
      ["Pool", "Period", "Account", "Before", "Now"],
      changes.pastAmounts.map((c) => [TITLES[c.pool], String(c.period), c.account, usdc(c.before), usdc(c.now)]),
      "None.",
    ),
  ].join("\n\n");
}

/** Base units as USDC with all 6 decimals, for example 1,285.714285. */
export function usdc(amount: bigint): string {
  const text = amount.toString().padStart(7, "0");
  return `${text.slice(0, -6).replace(/\B(?=(\d{3})+$)/g, ",")}.${text.slice(-6)}`;
}

function list(items: string[], empty = ""): string {
  return items.length > 0 ? items.map((i) => `- ${i}`).join("\n") : empty;
}

function table(headings: string[], rows: string[][], empty = "Nobody."): string {
  if (rows.length === 0) return empty;
  return [headings, headings.map(() => "---"), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");
}
