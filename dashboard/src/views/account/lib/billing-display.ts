import { detectPhonePlatform } from "../../../lib/phone-platform.ts";

/** Display only. The account service still verifies access and spend approval. */
export function billingReadOnly(device: {
  readonly userAgent: string;
  readonly maxTouchPoints?: number;
  readonly userAgentData?: { readonly mobile?: boolean; readonly platform?: string };
} | undefined = typeof navigator === "undefined" ? undefined : navigator): boolean {
  return !device || !device.userAgent || device.userAgentData?.mobile === true ||
    device.userAgentData?.platform?.toLowerCase() === "android" ||
    detectPhonePlatform(device) !== undefined;
}
