/**
 * A translation held to a price. Every answer's cost is counted as it comes; with maxUsd (what the person's yes still
 * covers) no new request starts once the answers so far, and the requests on their way at the average so far, reach it.
 * The translation then stops (OverBudgetError) instead of passing the price that was on the button. What was paid is
 * known on every way out: spent().
 */
import type { ChatClient } from "@subtitly/core";
import { OverBudgetError } from "./errors.js";

export interface BudgetedChat {
  client: ChatClient;
  /** What the answers so far cost (USD). */
  spent(): number;
  /** A request was refused because the price would have been passed. */
  over(): boolean;
}

export function budgetedChat(inner: ChatClient, maxUsd: number | undefined): BudgetedChat {
  let spent = 0;
  let answered = 0;
  let waiting = 0;
  let over = false;
  return {
    spent: () => spent,
    over: () => over,
    client: {
      chat: async (req) => {
        const average = answered > 0 ? spent / answered : 0;
        if (maxUsd !== undefined && spent + waiting * average >= maxUsd) {
          over = true;
          throw new OverBudgetError();
        }
        waiting += 1;
        try {
          const r = await inner.chat(req);
          spent += r.usage?.costUsd ?? 0;
          answered += 1;
          return r;
        } finally {
          waiting -= 1;
        }
      },
    },
  };
}
