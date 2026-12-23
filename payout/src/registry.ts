/** Rebuilds the node registry from its events and counts each operator account's paid days (spec §4 and §6). */
import type { Address, Hex } from "viem";

import type { Calendar } from "./calendar.ts";
import { DAY_SECONDS, formatDay } from "./calendar.ts";
import type { PayoutEvent } from "./events.ts";
import type { Dormancy } from "./files.ts";

/** The same fields as SkypierVPN.nodeOf. A time is 0 if the step hasn't happened. */
export type Node = {
  operator: Address;
  status: "pending" | "validated" | "deactivated";
  registeredAt: number;
  /** Set back to 0 when the node registers again. */
  validatedAt: number;
  deactivatedAt: number;
};

/**
 * The registry's state after the events applied so far. It keeps a status per node and never counts validations minus
 * deactivations: a Pending node that is deactivated emits only NodeDeactivated.
 *
 * It accepts only the steps the contract allows. Any other step means that the RPC left out an event, and a missing
 * event could change who is paid without changing any total.
 */
export class Registry {
  readonly nodes = new Map<Hex, Node>();
  readonly approved = new Set<Address>();
  /** Every account that ever held the role or registered a node. */
  readonly operatorsSeen = new Set<Address>();

  apply(event: PayoutEvent): void {
    switch (event.name) {
      case "nodeRegistered":
        this.#register(event.nodeId, event.operator, event.time);
        break;
      case "nodeValidated": {
        const node = this.#node(event.nodeId);
        allowed(node.status === "pending", `node ${event.nodeId} was validated while ${node.status}`);
        allowed(this.approved.has(node.operator), `node ${event.nodeId} was validated without an approved operator`);
        node.status = "validated";
        node.validatedAt = event.time;
        break;
      }
      case "nodeDeactivated": {
        const node = this.#node(event.nodeId);
        allowed(node.status !== "deactivated", `node ${event.nodeId} was deactivated twice`);
        node.status = "deactivated";
        node.deactivatedAt = event.time;
        break;
      }
      case "operatorApproved":
        allowed(!this.approved.has(event.operator), `operator ${event.operator} was approved twice`);
        this.approved.add(event.operator);
        this.operatorsSeen.add(event.operator);
        break;
      case "operatorRemoved":
        allowed(this.approved.has(event.operator), `operator ${event.operator} was removed without being approved`);
        this.approved.delete(event.operator);
        break;
    }
  }

  /** Matches SkypierVPN.validatedNodeCount. */
  validatedNodeCount(operator: Address): number {
    return [...this.nodes.values()].filter((n) => n.status === "validated" && n.operator === operator).length;
  }

  /** The accounts to pay for a day that ends now: those with an operational node that is not in `dormant`. */
  payableAccounts(dormant: ReadonlySet<Hex>): Set<Address> {
    const accounts = new Set<Address>();
    for (const [nodeId, node] of this.nodes) {
      if (node.status === "validated" && this.approved.has(node.operator) && !dormant.has(nodeId)) accounts.add(payeeOf(node));
    }
    return accounts;
  }

  #register(nodeId: Hex, operator: Address, time: number): void {
    allowed(this.approved.has(operator), `node ${nodeId} was registered without an approved operator`);
    const before = this.nodes.get(nodeId);
    allowed(before === undefined || before.operator === operator, `node ${nodeId} changed operator`);
    allowed(before === undefined || before.status === "deactivated", `node ${nodeId} was registered twice`);
    const deactivatedAt = before?.deactivatedAt ?? 0;
    this.nodes.set(nodeId, { operator, status: "pending", registeredAt: time, validatedAt: 0, deactivatedAt });
  }

  #node(nodeId: Hex): Node {
    const node = this.nodes.get(nodeId);
    if (node === undefined) throw new Error(`node ${nodeId} was never registered. ${MISSING}`);
    return node;
  }
}

const MISSING =
  "At least one event is missing: the RPC left it out, or fromBlock is too late. Use another provider or an earlier block";

function allowed(ok: boolean, problem: string): void {
  if (!ok) throw new Error(`${problem}, which the contract doesn't allow. ${MISSING}`);
}

/** Which account a node pays. The only place that decides it, so that mainnet can replace it. */
function payeeOf(node: Node): Address {
  return node.operator;
}

/** Counted days per account in each period: `days[period - 1]`. Accounts with none are left out. */
export function countDays(
  events: PayoutEvent[],
  dormancy: Dormancy,
  calendar: Calendar,
  periods: number,
): Map<Address, number>[] {
  const registry = new Registry();
  const known = new Set(events.flatMap((e) => (e.name === "nodeRegistered" ? [e.nodeId] : [])));
  for (const [day, nodes] of dormancy) {
    const stranger = [...nodes].find((nodeId) => !known.has(nodeId));
    if (stranger !== undefined) {
      throw new Error(
        `dormancy list, ${formatDay(day)}: node ${stranger} was never registered. Check the id. ` +
          "If it is right, the RPC left out an event, or fromBlock is too late",
      );
    }
  }

  const days: Map<Address, number>[] = [];
  let next = 0;
  for (let period = 1; period <= periods; ++period) {
    const counted = new Map<Address, number>();
    for (let day = calendar.startDay(period); day <= calendar.lastDay(period); ++day) {
      // The registry as it is when the day ends. A block at exactly 00:00 belongs to the next day.
      const dayEnd = (day + 1) * DAY_SECONDS;
      for (let e = events[next]; e !== undefined && e.time < dayEnd; e = events[++next]) registry.apply(e);
      for (const account of registry.payableAccounts(dormancy.get(day) ?? new Set())) {
        counted.set(account, (counted.get(account) ?? 0) + 1);
      }
    }
    days.push(counted);
  }
  return days;
}
