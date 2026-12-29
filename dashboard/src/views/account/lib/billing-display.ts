import { detectPhonePlatform } from "../../../lib/phone-platform.ts";
import {
  hasPlatformExtensionCapability,
  isTakosEmbeddedRuntime,
  runtimeStandaloneAccountOrigin,
} from "../../../lib/runtime-capabilities.ts";

interface BillingDevice {
  readonly userAgent: string;
  readonly maxTouchPoints?: number;
  readonly userAgentData?: {
    readonly mobile?: boolean;
    readonly platform?: string;
    readonly brands?: readonly { readonly brand: string }[];
  };
}

function embedded(): boolean {
  return isTakosEmbeddedRuntime() || (typeof window !== "undefined" && window.top !== window.self);
}

/** The Web RP advertises this only when the personal Account binding is ready. */
export function personalBillingAvailable(): boolean {
  return !embedded() && hasPlatformExtensionCapability("takosumi.web-billing.v1") &&
    !hasPlatformExtensionCapability("billing.commercial.v1") && !!runtimeStandaloneAccountOrigin();
}

/** Display only. A browser signature can never substitute for the issuer session,
 * a current billing role or approval. Unidentified mobile clients remain viewers. */
export function billingReadOnly(
  device: BillingDevice | undefined = typeof navigator === "undefined" ? undefined : navigator,
): boolean {
  if (!device?.userAgent || embedded()) return true;
  const { userAgent: agent, userAgentData: hints } = device;
  if (/\bwv\b|webview/iu.test(agent) || hints?.brands?.some(entry => /webview/iu.test(entry.brand))) return true;

  const phone = detectPhonePlatform(device);
  const platform = hints?.platform?.toLowerCase();
  if (!phone) return hints?.mobile === true || platform === "android" || platform === "ios";
  if (!personalBillingAvailable()) return true;
  if (phone === "android") {
    if (platform && platform !== "android") return true;
    // Android WebView on older devices used Version/4.0 without the wv token.
    return /\bVersion\//iu.test(agent) ||
      !/\b(?:Chrome\/[\d.]+ (?:Mobile )?Safari\/[\d.]+|Firefox\/[\d.]+)$/iu.test(agent);
  }
  // WKWebView and desktop-mode iPads may be indistinguishable. Require an
  // explicit mobile browser signature rather than screen size or touch alone.
  if (platform && platform !== "ios") return true;
  return !/\b(?:iPhone|iPad|iPod)\b/iu.test(agent) ||
    !/\b(?:Version|CriOS|FxiOS)\/[\d.]+ Mobile\/\w+ Safari\/[\d.]+$/iu.test(agent);
}
