#!/usr/bin/env python3
"""Recalculates a payout with a second, separate method and compares every amount, total, root, proof and
claim file.

    python3 check/recalculate.py <payout folder>

It reads the raw logs and input files in the folder and shares no code with the TypeScript script. It uses only Python's
standard library: its own Keccak-256, its own event decoding, days counted from time intervals instead of by replaying
events, and exact fractions that are rounded down once. Exit code 0 means everything matches.
"""

import json
import sys
from bisect import bisect_right
from datetime import date
from fractions import Fraction
from pathlib import Path

DAY = 86_400
NEVER = float("inf")
POOLS = {"network": 0, "builder": 1}
WORK_DAYS = {"Full Time": 9, "Full Time Flex": 7, "Part Time": 5}


# ---------------------------------------------------------------- Keccak-256

_MASK = (1 << 64) - 1


def _round_constants():
    """The 24 iota constants, from the linear feedback shift register in the Keccak specification."""
    r = 1
    for _ in range(24):
        constant = 0
        for j in range(7):
            if r & 1:
                constant |= 1 << ((1 << j) - 1)
            r = (r << 1) ^ (0x171 if r & 0x80 else 0)
        yield constant


_RC = list(_round_constants())


def _rotl(value, n):
    n %= 64
    return ((value << n) | (value >> (64 - n))) & _MASK


def _permute(a):
    for constant in _RC:
        c = [a[x] ^ a[x + 5] ^ a[x + 10] ^ a[x + 15] ^ a[x + 20] for x in range(5)]
        d = [c[(x + 4) % 5] ^ _rotl(c[(x + 1) % 5], 1) for x in range(5)]
        a = [a[i] ^ d[i % 5] for i in range(25)]
        x, y, lane = 1, 0, a[1]
        for t in range(24):
            x, y = y, (2 * x + 3 * y) % 5
            a[x + 5 * y], lane = _rotl(lane, (t + 1) * (t + 2) // 2), a[x + 5 * y]
        a = [a[i] ^ (~a[i - i % 5 + (i + 1) % 5] & a[i - i % 5 + (i + 2) % 5]) for i in range(25)]
        a[0] ^= constant
    return a


def keccak256(data):
    rate = 136
    data += b"\x01" + b"\x00" * (-(len(data) + 1) % rate)
    data = data[:-1] + bytes([data[-1] | 0x80])
    state = [0] * 25
    for start in range(0, len(data), rate):
        for i in range(rate // 8):
            state[i] ^= int.from_bytes(data[start + 8 * i : start + 8 * i + 8], "little")
        state = _permute(state)
    return b"".join(lane.to_bytes(8, "little") for lane in state[:4])


# ---------------------------------------------------------------- the chain's logs

TOPICS = {
    "0x" + keccak256(signature.encode()).hex(): signature.split("(")[0]
    for signature in [
        "AccessPurchased(address,uint256,uint256,uint256,uint256,uint48)",
        "PoolFunded(uint8,address,uint256)",
        "MerkleRootSet(uint8,bytes32,uint256,uint48)",
        "Claimed(uint8,address,uint256,uint256)",
        "NodeRegistered(bytes32,address,bytes,address)",
        "NodeValidated(bytes32,address,address)",
        "NodeDeactivated(bytes32,address,address)",
        "RoleGranted(bytes32,address,address)",
        "RoleRevoked(bytes32,address,address)",
    ]
}
OPERATOR_ROLE = "0x" + keccak256(b"OPERATOR_ROLE").hex()


def read_logs(logs, contract):
    """(name, time, indexed values, data words) of one contract's known events, in chain order."""
    found = []
    for log in sorted(logs, key=lambda log: (log["blockNumber"], log["logIndex"])):
        name = TOPICS.get(log["topics"][0]) if log["topics"] else None
        if name and log["address"].lower() == contract.lower():
            data = log["data"][2:]
            words = [int(data[i : i + 64], 16) for i in range(0, len(data), 64)]
            found.append((name, log["time"], log["topics"][1:], words))
    return found


def as_address(topic):
    return "0x" + topic[-40:].lower()


# ---------------------------------------------------------------- Network Pool

def intervals(changes):
    """[(start, end)] during which something was on, from its (time, on) changes in chain order."""
    result, since = [], None
    for time, on in changes:
        if on and since is None:
            since = time
        elif not on and since is not None:
            result.append((since, time))
            since = None
    return result + ([(since, NEVER)] if since is not None else [])


def on_at_end_of_day(spans, day):
    """Whether one of the spans covers the last instant of the UTC day."""
    midnight = (day + 1) * DAY
    return any(start < midnight <= end for start, end in spans)


def network_days(vpn_logs, dormant, first_day, periods):
    """{account: set of counted days} per period."""
    operator_of, node_changes, role_changes = {}, {}, {}
    for name, time, topics, _ in vpn_logs:
        if name == "NodeRegistered":
            operator_of[topics[0]] = as_address(topics[1])
        elif name in ("NodeValidated", "NodeDeactivated"):
            node_changes.setdefault(topics[0], []).append((time, name == "NodeValidated"))
        elif topics[0] == OPERATOR_ROLE:
            role_changes.setdefault(as_address(topics[1]), []).append((time, name == "RoleGranted"))
    validated = {node: intervals(changes) for node, changes in node_changes.items()}
    approved = {account: intervals(changes) for account, changes in role_changes.items()}

    result = [{} for _ in range(periods)]
    for node, spans in validated.items():
        account = operator_of[node]
        for i in range(periods * 14):
            day = first_day + i
            if (
                (node, day) not in dormant
                and on_at_end_of_day(spans, day)
                and on_at_end_of_day(approved.get(account, []), day)
            ):
                result[i // 14].setdefault(account, set()).add(day)
    return result


# ---------------------------------------------------------------- Builder Pool

def day_number(text):
    return (date.fromisoformat(text) - date(1970, 1, 1)).days


def applies(history, period):
    """The entry that applies in a period: the last one that started in or before it."""
    started = bisect_right([entry["fromPeriod"] for entry in history], period)
    if started == 0:
        sys.exit(f"nothing applies in period {period}: {history}")
    return history[started - 1]


def builder_pay(client_money, top_ups, payroll, first_day, period):
    """({account: (owed, regular pay, bonus)}, shortfall) for one period. Top-ups never pay bonuses."""
    days = range(first_day + (period - 1) * 14, first_day + period * 14)
    hourly = Fraction(applies(payroll["baseRates"], period)["usdcPerHour"]) * 10**6
    owed, weights = {}, {}
    for person in payroll["people"]:
        start = day_number(person["startDate"])
        left, kind = NEVER, None
        if "departure" in person:
            left, kind = day_number(person["departure"]["date"]), person["departure"]["type"]
        paid_until = left + 78 * 7 if kind == "layoff" else left
        paid = sum(start <= day <= paid_until for day in days)
        employed = sum(start <= day <= left for day in days)
        # Someone who leaves voluntarily or is dismissed gets no bonus for the period they leave in.
        if kind in ("voluntary", "for cause") and left <= days[-1]:
            employed = 0
        if paid:
            term = applies(person["terms"], period)
            account = applies(person["accounts"], period)["account"].lower()
            level, schedule = Fraction(term["level"]), WORK_DAYS[term["workClass"]]
            owed[account] = int(hourly * 8 * level * schedule * Fraction(paid, 14))
            weights[account] = level * Fraction(schedule, 9) * Fraction(employed, 14)

    total = sum(owed.values())
    if total > client_money + top_ups:
        percentage = Fraction(client_money + top_ups, total)
        return {a: (amount, int(amount * percentage), 0) for a, amount in owed.items()}, total - client_money - top_ups
    pot, all_weights = max(0, client_money - total), sum(weights.values())
    return {
        a: (amount, amount, int(pot * weights[a] / all_weights) if all_weights else 0) for a, amount in owed.items()
    }, 0


# ---------------------------------------------------------------- pools and trees

def period_of(time, first_day):
    return (time // DAY - first_day) // 14 + 1


def incomes(pool_logs, first_day, periods):
    """([network income], [builder income], [builder top-ups]) per period."""
    network, builder, top_ups = ([0] * (periods + 1) for _ in range(3))
    # A root covers the periods up to the end nearest to the one that was typed, if they were over when it was posted.
    start = lambda period: (first_day + (period - 1) * 14) * DAY
    nearest_end = lambda typed: min(range(1, periods + 2), key=lambda p: (abs(start(p + 1) - typed), -p))
    builder_roots = [
        (i, min(nearest_end(words[2]), sum(start(p + 1) <= time for p in range(1, periods + 2))))
        for i, (name, time, topics, words) in enumerate(pool_logs)
        if name == "MerkleRootSet" and int(topics[0], 16) == POOLS["builder"]
    ]
    for i, (name, time, topics, words) in enumerate(pool_logs):
        if name == "AccessPurchased":
            period = period_of(time, first_day)
            if period < 1:
                sys.exit("a client paid before period 1")
            if period <= periods:
                network[period] += words[2]
                builder[period] += words[3]
        elif name == "PoolFunded" and int(topics[0], 16) == POOLS["builder"]:
            # The oldest period that had ended without a root when the money arrived, or else the current one.
            closed = {p for at, last in builder_roots if at < i for p in range(1, last + 1)}
            period = next(p for p in range(1, 10**6) if p not in closed)
            period = min(period, max(1, period_of(time, first_day)))
            if period <= periods:
                top_ups[period] += words[0]
    return network[1:], builder[1:], top_ups[1:]


def ledger(pool_logs, pool):
    """(received, {account: claimed}) of one pool."""
    received, claimed = 0, {}
    for name, _, topics, words in pool_logs:
        if name == "AccessPurchased":
            received += words[2 + POOLS[pool]]
        elif name in ("PoolFunded", "Claimed") and int(topics[0], 16) == POOLS[pool]:
            if name == "PoolFunded":
                received += words[0]
            else:
                account = as_address(topics[1])
                claimed[account] = claimed.get(account, 0) + words[0]
    return received, claimed


def leaf(pool, account, amount):
    encoded = POOLS[pool].to_bytes(32, "big") + bytes.fromhex(account[2:]).rjust(32, b"\0") + amount.to_bytes(32, "big")
    return keccak256(keccak256(encoded))


def pair(a, b):
    return keccak256(min(a, b) + max(a, b))


def merkle_root(leaves):
    """OpenZeppelin's StandardMerkleTree: sorted leaves fill the end of an array, backwards; node i joins 2i+1, 2i+2."""
    tree = [b""] * (len(leaves) - 1) + sorted(leaves, reverse=True)
    for i in reversed(range(len(leaves) - 1)):
        tree[i] = pair(tree[2 * i + 1], tree[2 * i + 2])
    return tree[0]


# ---------------------------------------------------------------- comparison

class Comparison:
    def __init__(self):
        self.checked = 0
        self.differences = []

    def same(self, what, script, here):
        self.checked += 1
        if script != here:
            self.differences.append(f"{what}: the script says {script}, this check says {here}")


def recalculate(folder):
    def read(name):
        return json.loads((Path(folder) / name).read_text(encoding="utf-8"), object_pairs_hook=no_repeated_keys)

    config, chain, payroll, result = (read(f"{n}.json") for n in ("config", "chain", "payroll", "result"))
    dormant = {(d["nodeId"].lower(), day_number(d["date"])) for d in read("dormancy.json")["days"]}
    periods = result["period"]
    first_day = day_number(config["period1Start"])
    pool_logs = read_logs(chain["logs"], config["paymentPool"])
    vpn_logs = read_logs(chain["logs"], config["skypierVPN"])
    compare = Comparison()

    earned = {"network": {}, "builder": {}}
    network_income, builder_income, top_ups = incomes(pool_logs, first_day, periods)
    days = network_days(vpn_logs, dormant, first_day, periods)
    client_money = reserve = 0
    compare.same("number of periods", len(result["periods"]), periods)
    for i in range(periods):
        period, script = i + 1, result["periods"][i]

        shares = {a: int(Fraction(network_income[i], len(days[i])) * Fraction(len(d), 14)) for a, d in days[i].items()}
        compare.same(f"period {period}, Network Pool income", int(script["network"]["income"]), network_income[i])
        compare.same(
            f"period {period}, Network Pool shares",
            {a["account"].lower(): (a["days"], int(a["share"])) for a in script["network"]["accounts"]},
            {a: (len(days[i][a]), share) for a, share in shares.items()},
        )

        client_money += builder_income[i]
        reserve += top_ups[i]
        holds = [h for h in payroll.get("heldForOverpaid", []) if h["fromPeriod"] <= period]
        held = min(reserve, int(Fraction(holds[-1]["usdc"]) * 10**6) if holds else 0)
        available = client_money + reserve - held
        people, shortfall = builder_pay(client_money, reserve - held, payroll, first_day, period)
        compare.same(f"period {period}, Builder Pool available", int(script["builder"]["available"]), available)
        compare.same(f"period {period}, held for overpaid accounts", int(script["builder"]["held"]), held)
        compare.same(f"period {period}, regular pay owed", int(script["builder"]["owed"]), sum(p[0] for p in people.values()))
        compare.same(f"period {period}, Builder Pool shortfall", int(script["builder"]["shortfall"]), shortfall)
        compare.same(
            f"period {period}, Builder Pool pay",
            {p["account"].lower(): tuple(int(p[k]) for k in ("owed", "regular", "bonus")) for p in script["builder"]["people"]},
            people,
        )
        # Pay comes out of client money first; only what that can't cover comes out of the top-ups.
        after = client_money - sum(regular + bonus for _, regular, bonus in people.values())
        before, client_money, reserve = reserve, max(0, after), reserve + min(0, after)
        # What rounding leaves of a shortfall stays in the pool and pays nobody.
        if shortfall > 0:
            client_money, reserve = 0, held
        compare.same(f"period {period}, top-ups used", int(script["builder"]["topUpsUsed"]), before - reserve)
        compare.same(f"period {period}, client money left", int(script["builder"]["left"]), client_money)
        compare.same(f"period {period}, top-ups left", int(script["builder"]["topUpsLeft"]), reserve)

        for account, share in shares.items():
            earned["network"][account] = earned["network"].get(account, 0) + share
        for account, (_, regular, bonus) in people.items():
            earned["builder"][account] = earned["builder"].get(account, 0) + regular + bonus

    period_end = (first_day + periods * 14) * DAY
    for pool in POOLS:
        posted = any(n == "MerkleRootSet" and int(t[0], 16) == POOLS[pool] for n, _, t, _ in pool_logs)
        check_pool(compare, pool, result["pools"][pool], earned[pool], ledger(pool_logs, pool), period_end, posted)
    check_claim_files(compare, Path(folder), config, result, {pool: ledger(pool_logs, pool)[1] for pool in POOLS})
    return compare


def check_claim_files(compare, folder, config, result, claimed):
    """Builds every claim file again from the trees checked above. Also finds a missing file and an extra field."""
    expected = {}
    for pool, number in POOLS.items():
        for claim in result["pools"][pool].get("tree", {}).get("claims", []):
            account, amount = claim["account"], int(claim["cumulativeAmount"])
            new = amount - claimed[pool].get(account.lower(), 0)
            if new > 0:
                expected.setdefault(account, []).append((number, amount, claim["proof"], new))
    files = {}
    for path in (folder / "claims").iterdir():
        files[path.name] = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=no_repeated_keys)
    compare.same("who gets a claim file", sorted(files), sorted(f"{account}.json" for account in expected))
    for account, claims in expected.items():
        paid = sum(new for *_, new in claims)
        compare.same(
            f"claim file of {account}",
            as_text(files.get(f"{account}.json")),
            as_text({
                "account": account,
                "period": result["period"],
                "amount": f"{paid // 10**6:,}.{paid % 10**6:06} USDC",
                "chainId": config["chainId"],
                "claims": [{"pool": n, "cumulativeAmount": str(a), "proof": proof} for n, a, proof, _ in claims],
                "transaction": {"to": config["paymentPool"], "data": claim_many(claims)},
            }),
        )


def as_text(value):
    """One spelling for comparing JSON: fields in order, and addresses without the capitals of their checksum."""
    return json.dumps(value, sort_keys=True).lower()


def claim_many(claims):
    """The call data of claimMany((uint8,uint256,bytes32[])[]), laid out by hand from the ABI specification."""
    def word(number):
        return number.to_bytes(32, "big")

    entries = [
        word(pool) + word(amount) + word(96) + word(len(proof)) + b"".join(bytes.fromhex(p[2:]) for p in proof)
        for pool, amount, proof, _ in claims
    ]
    offsets = [word(32 * len(entries) + sum(len(e) for e in entries[:i])) for i in range(len(entries))]
    selector = keccak256(b"claimMany((uint8,uint256,bytes32[])[])")[:4]
    return "0x" + (selector + word(32) + word(len(entries)) + b"".join(offsets + entries)).hex()


def check_pool(compare, pool, script, earned, received_and_claimed, period_end, replaces_root):
    received, claimed = received_and_claimed
    totals = {a: max(earned.get(a, 0), claimed.get(a, 0)) for a in earned.keys() | claimed.keys()}
    totals = {a: amount for a, amount in totals.items() if amount > 0}
    total = sum(totals.values())
    compare.same(f"{pool}: received", int(script["received"]), received)
    compare.same(f"{pool}: top-up needed", int(script["topUpNeeded"]), max(0, total - received))
    compare.same(f"{pool}: claimed", int(script["claimed"]), sum(claimed.values()))
    compare.same(f"{pool}: total of all accounts", int(script["total"]), total)
    compare.same(
        f"{pool}: earned, claimed, lifetime total and still to recover",
        {
            a["account"].lower(): tuple(int(a[k]) for k in ("earned", "claimed", "cumulative", "toRecover"))
            for a in script["accounts"]
        },
        {a: (earned.get(a, 0), claimed.get(a, 0), amount, amount - earned.get(a, 0)) for a, amount in totals.items()},
    )
    tree = script.get("tree")
    if not totals and replaces_root:
        totals = {"0x" + "0" * 40: 0}  # An empty tree isn't possible, so one leaf that nobody can use.
    if not totals:
        compare.same(f"{pool}: tree", tree, None)
        return
    if tree is None:
        compare.same(f"{pool}: tree", None, "a tree")
        return
    root = merkle_root([leaf(pool, a, amount) for a, amount in totals.items()])
    compare.same(f"{pool}: pool number", tree["pool"], POOLS[pool])
    compare.same(f"{pool}: total", int(tree["totalCumulative"]), total)
    compare.same(f"{pool}: period end", tree["periodEnd"], period_end)
    compare.same(f"{pool}: root", tree["root"], "0x" + root.hex())
    claims = {c["account"].lower(): int(c["cumulativeAmount"]) for c in tree["claims"]}
    compare.same(f"{pool}: amounts in the tree", claims, totals)
    for claim in tree["claims"]:
        node = leaf(pool, claim["account"], int(claim["cumulativeAmount"]))
        for sibling in claim["proof"]:
            node = pair(node, bytes.fromhex(sibling[2:]))
        compare.same(f"{pool}: where the proof of {claim['account']} leads", "0x" + node.hex(), "0x" + root.hex())


def no_repeated_keys(pairs):
    """JSON allows a key twice and keeps the last one, which could hide a mistake in the payroll file."""
    found = dict(pairs)
    if len(found) != len(pairs):
        sys.exit(f"a field appears twice in: {[key for key, _ in pairs]}")
    return found


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    compare = recalculate(sys.argv[1])
    for difference in compare.differences:
        print(f"DIFFERENT  {difference}")
    if compare.differences:
        sys.exit(f"{len(compare.differences)} of {compare.checked} comparisons differ. Don't post these roots.")
    print(f"All {compare.checked} comparisons match.")


if __name__ == "__main__":
    main()
