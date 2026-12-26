import type { ChatClient } from "@subtitly/core";
import { describe, expect, it } from "vitest";
import { budgetedChat } from "../src/chat-budget.js";

/** A model whose every answer costs the same, after a moment. */
const model = (costUsd: number, calls: { n: number }): ChatClient => ({
  chat: async () => {
    calls.n += 1;
    await new Promise((r) => setTimeout(r, 5));
    return { text: "{}", model: "m", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2, costUsd } };
  },
});

describe("a translation held to the price on the button", () => {
  it("stops asking once the answers so far reach what the yes covers, and knows what it paid", async () => {
    const calls = { n: 0 };
    const held = budgetedChat(model(0.01, calls), 0.035);
    const req = { model: "m", messages: [] } as never;
    for (let i = 0; i < 4; i++) await held.client.chat(req);
    expect(held.spent()).toBeCloseTo(0.04, 9);
    // the fifth request is never sent
    await expect(held.client.chat(req)).rejects.toMatchObject({ name: "OverBudgetError" });
    expect(calls.n).toBe(4);
    expect(held.over()).toBe(true);
  });

  it("requests on their way count at the average so far: six at a time cannot run past it together", async () => {
    const calls = { n: 0 };
    const held = budgetedChat(model(0.01, calls), 0.05);
    const req = { model: "m", messages: [] } as never;
    await held.client.chat(req);
    await held.client.chat(req);
    // 0.02 paid; six more start at once: three fit (0.02 + 3 x 0.01 = 0.05), the others are refused before they are sent
    const six = await Promise.allSettled(Array.from({ length: 6 }, () => held.client.chat(req)));
    expect(six.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    expect(calls.n).toBe(5);
    expect(held.spent()).toBeCloseTo(0.05, 9);
  });

  it("without a yes to hold it to, nothing is refused; an answer without a price counts as nothing", async () => {
    const calls = { n: 0 };
    const held = budgetedChat(model(5, calls), undefined);
    await held.client.chat({ model: "m", messages: [] } as never);
    await held.client.chat({ model: "m", messages: [] } as never);
    expect(held.over()).toBe(false);
    expect(held.spent()).toBe(10);
  });
});
