import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/erp/telegram", () => ({ tg: async () => null }));
vi.mock("@/lib/saas/telegram", () => ({ getTelegramConfig: async () => ({ botToken: "", alertChatId: "" }) }));
import { keyReminderDue } from "../amazon-key-alerts";

describe("keyReminderDue", () => {
  it("stays quiet more than 30 days out", () => {
    expect(keyReminderDue(31, null)).toBeNull();
  });
  it("sends each stage once, nearest first", () => {
    expect(keyReminderDue(30, null)).toBe(30);
    expect(keyReminderDue(20, 30)).toBeNull();
    expect(keyReminderDue(7, 30)).toBe(7);
    expect(keyReminderDue(3, 7)).toBeNull();
    expect(keyReminderDue(0, 7)).toBe(0);
    expect(keyReminderDue(-5, 0)).toBeNull();
  });
  it("a missed run still sends the nearest stage only", () => {
    expect(keyReminderDue(5, null)).toBe(7);
    expect(keyReminderDue(-2, 30)).toBe(0);
  });
});
