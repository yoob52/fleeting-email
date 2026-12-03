const KEYWORDS =
  "验证码|校验码|动态码|确认码|安全码|登录码|激活码|verification code|security code|login code|sign-in code|one[- ]time (?:pass)?code|one[- ]time password|passcode|otp|code|pin";

const AFTER_KEYWORD = new RegExp(`(?:${KEYWORDS})[^0-9]{0,30}?(?<![0-9A-Za-z])(\\d{4,8})(?![0-9A-Za-z])`, "i");
const BEFORE_KEYWORD = new RegExp(
  `(?<![0-9A-Za-z])(\\d{4,8})(?![0-9A-Za-z])[^0-9\\n]{0,20}?(?:is your|是你的|是您的|为你的|为您的)`,
  "i",
);
const SIX_DIGITS = /(?<![0-9A-Za-z])(\d{6})(?![0-9A-Za-z])/;

/** Finds a one-time numeric code in a message, or null. */
export function extractOtp(subject: string, text: string): string | null {
  const body = `${subject}\n${text}`;
  const match = body.match(AFTER_KEYWORD) || body.match(BEFORE_KEYWORD) || subject.match(SIX_DIGITS);
  return match ? match[1] : null;
}
