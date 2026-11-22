/**
 * What the account panel shows: credit left, the key's own limit, about how many hours of video that buys at the
 * current models, and whether it is time to warn. OpenRouter bills in USD; the window shows euros.
 */
import { EUR_PER_USD, hoursOfVideo } from "./estimate.js";
import type { AccountInfo } from "./openrouter-account.js";
import type { Settings } from "./settings.js";

export interface AccountView extends AccountInfo {
  eurPerUsd: number;
  /** The money the next job can really use: the smaller of the credit and what is left of the key's limit. */
  availableUsd?: number;
  availableEur?: number;
  hoursLeft?: number;
  lowCredit: boolean;
  lowCreditHours: number;
  monthSpentEur: number;
  monthCapEur: number;
}

export function accountView(info: AccountInfo, s: Settings, monthSpentUsd: number): AccountView {
  const parts: number[] = [];
  if (typeof info.creditLeftUsd === "number") parts.push(info.creditLeftUsd);
  if (typeof info.limitRemainingUsd === "number") parts.push(Math.max(0, info.limitRemainingUsd));
  const availableUsd = parts.length > 0 ? Math.min(...parts) : undefined;
  const hoursLeft = availableUsd !== undefined ? hoursOfVideo(availableUsd, s) : undefined;
  return {
    ...info,
    eurPerUsd: EUR_PER_USD,
    ...(availableUsd !== undefined ? { availableUsd, availableEur: availableUsd * EUR_PER_USD } : {}),
    ...(hoursLeft !== undefined ? { hoursLeft } : {}),
    lowCredit: info.connected && hoursLeft !== undefined && s.lowCreditHours > 0 && hoursLeft < s.lowCreditHours,
    lowCreditHours: s.lowCreditHours,
    monthSpentEur: monthSpentUsd * EUR_PER_USD,
    monthCapEur: s.monthlyCapEur,
  };
}
