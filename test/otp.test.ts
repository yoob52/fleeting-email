import { describe, expect, it } from "vitest";
import { extractOtp } from "../src/otp";

describe("extractOtp", () => {
  it.each([
    ["Your login code", "Use code 482916 to sign in", "482916"],
    ["验证码", "您的验证码为：739204，10 分钟内有效", "739204"],
    ["Welcome", "739204 is your verification code", "739204"],
    ["Your code is 123456", "", "123456"],
    ["PIN", "Your PIN: 4821", "4821"],
  ])("finds the code in %s", (subject, text, expected) => {
    expect(extractOtp(subject, text)).toBe(expected);
  });

  it.each([
    ["Invoice", "Order 2024 total $120"],
    ["Hello", "Call us at 400-800-1234"],
    ["Promo", "Use code SAVE20 at checkout"],
  ])("ignores %s", (subject, text) => {
    expect(extractOtp(subject, text)).toBeNull();
  });
});
