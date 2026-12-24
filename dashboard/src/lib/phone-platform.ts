/** Device detection on the Open path must not load QR encoding or sharing. */
export type PhonePlatform = "ios" | "android";

/** The phone this page runs on, if it is one: iPhone, iPad (also iPadOS's desktop agent) or Android. */
export function detectPhonePlatform(input: {
  readonly userAgent: string;
  readonly maxTouchPoints?: number;
}): PhonePlatform | undefined {
  const agent = input.userAgent;
  if (/android/iu.test(agent)) return "android";
  if (/iphone|ipad|ipod/iu.test(agent)) return "ios";
  // iPadOS 13+ asks for desktop pages with a Mac agent; a Mac has no touch.
  if (/macintosh/iu.test(agent) && (input.maxTouchPoints ?? 0) > 1) return "ios";
  return undefined;
}
