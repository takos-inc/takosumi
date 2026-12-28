import { lookup } from "node:dns/promises";
import https from "node:https";
import { isIP } from "node:net";
import {
  assertHostNotBlocked,
  BlockedHostError,
} from "takosumi-contract/reference/host-blocklist";
import type { CredentialDriverFetch } from "../../../core/adapters/vault/driver_ports.ts";

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

interface SsrfSafeVaultFetchOptions {
  readonly resolveHost?: (hostname: string) => Promise<readonly string[]>;
  readonly requestImpl?: typeof https.request;
}

/**
 * Outbound HTTPS fetch for Node/Bun Vault credential verification and usage
 * probes. Enforces public HTTPS-only targets, resolves DNS before connecting,
 * rejects private/loopback/link-local/multicast IPs, pins the validated IP
 * directly on the TLS socket to prevent DNS rebinding, and never follows HTTP
 * redirects.
 */
export function createSsrfSafeVaultFetch(
  options: SsrfSafeVaultFetchOptions = {},
): CredentialDriverFetch {
  const resolveHost =
    options.resolveHost ??
    (async (hostname: string): Promise<readonly string[]> => {
      const results = await lookup(hostname, { all: true, verbatim: true });
      return results.map((entry) => entry.address.trim()).filter(Boolean);
    });
  const requestImpl = options.requestImpl ?? https.request;

  return async (input, init) => {
    const rawUrl = String(input);
    if (/[\s\r\n\0\\]/u.test(rawUrl)) {
      throw new BlockedHostError("vault outbound target URL", rawUrl);
    }
    const url = new URL(rawUrl);
    if (
      url.protocol !== "https:" ||
      url.username.length > 0 ||
      url.password.length > 0
    ) {
      throw new BlockedHostError("vault outbound target URL", url.origin);
    }
    const host = url.hostname.toLowerCase();
    const literalHost =
      host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
    const isHostIp = isIP(literalHost) !== 0;
    if (
      literalHost.length === 0 ||
      literalHost.endsWith(".") ||
      (!isHostIp && !literalHost.includes(".")) ||
      literalHost === "localhost" ||
      literalHost.endsWith(".localhost") ||
      literalHost.endsWith(".local") ||
      literalHost.endsWith(".internal") ||
      literalHost.endsWith(".home.arpa")
    ) {
      throw new BlockedHostError("vault outbound target host", host);
    }
    assertHostNotBlocked(literalHost, "vault outbound target host");

    const resolved = isHostIp
      ? [literalHost]
      : [...new Set(await resolveHost(literalHost))];
    if (resolved.length === 0) {
      throw new Error(`vault outbound target host could not be resolved: ${host}`);
    }
    for (const address of resolved) {
      if (isIP(address) === 0) {
        throw new BlockedHostError("vault outbound target host", address);
      }
      assertHostNotBlocked(address, "vault outbound target host");
    }
    const pinnedIp = resolved.find((address) => isIP(address) === 4) ?? resolved[0]!;
    const pinnedFamily = isIP(pinnedIp) as 4 | 6;

    const signal = init?.signal ?? undefined;
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException("The operation was aborted.", "AbortError");
    }

    const headers: Record<string, string> = {};
    if (init?.headers) {
      const normalized = new Headers(init.headers);
      normalized.forEach((value, key) => {
        headers[key] = value;
      });
    }
    const bodyBytes = await encodeRequestBody(init?.body);
    if (
      bodyBytes !== undefined &&
      !Object.keys(headers).some((key) => key.toLowerCase() === "content-length")
    ) {
      headers["content-length"] = String(bodyBytes.byteLength);
    }

    return await new Promise<Response>((resolveResponse, rejectResponse) => {
      let activeIncoming: { destroy(error?: Error): void } | undefined;
      const req = requestImpl(
        url,
        {
          method: init?.method ?? "GET",
          headers,
          ...(isHostIp ? {} : { servername: literalHost }),
          lookup: (_hostname, lookupOptions, callback) => {
            if (lookupOptions?.all) {
              (
                callback as unknown as (
                  err: NodeJS.ErrnoException | null,
                  addresses: readonly { readonly address: string; readonly family: number }[],
                ) => void
              )(null, [{ address: pinnedIp, family: pinnedFamily }]);
              return;
            }
            callback(null, pinnedIp, pinnedFamily);
          },
        },
        (incoming) => {
          const status = incoming.statusCode ?? 502;
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(incoming.headers)) {
            if (value === undefined) continue;
            if (Array.isArray(value)) {
              for (const item of value) responseHeaders.append(name, item);
            } else {
              responseHeaders.append(name, value);
            }
          }
          if (NULL_BODY_STATUSES.has(status) || (init?.method ?? "GET").toUpperCase() === "HEAD") {
            cleanupAbort();
            incoming.resume();
            resolveResponse(new Response(null, { status, headers: responseHeaders }));
            return;
          }
          activeIncoming = incoming;
          let streamSettled = false;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              incoming.on("data", (chunk: Uint8Array | string) => {
                if (streamSettled) return;
                controller.enqueue(
                  typeof chunk === "string"
                    ? new TextEncoder().encode(chunk)
                    : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
                );
              });
              incoming.on("end", () => {
                cleanupAbort();
                if (streamSettled) return;
                streamSettled = true;
                controller.close();
              });
              incoming.on("error", (err) => {
                cleanupAbort();
                if (streamSettled) return;
                streamSettled = true;
                controller.error(err);
              });
              incoming.on("close", cleanupAbort);
            },
            cancel() {
              streamSettled = true;
              cleanupAbort();
              incoming.destroy();
            },
          });
          resolveResponse(new Response(stream, { status, headers: responseHeaders }));
        },
      );

      const onAbort = () => {
        const reason =
          signal?.reason instanceof Error
            ? signal.reason
            : new DOMException("The operation was aborted.", "AbortError");
        activeIncoming?.destroy(reason instanceof Error ? reason : undefined);
        req.destroy(reason);
      };
      const cleanupAbort = () => {
        signal?.removeEventListener("abort", onAbort);
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      req.on("error", (error) => {
        cleanupAbort();
        rejectResponse(error);
      });
      if (bodyBytes !== undefined && bodyBytes.byteLength > 0) {
        req.write(bodyBytes);
      }
      req.end();
    });
  };
}

async function encodeRequestBody(
  body: RequestInit["body"],
): Promise<Uint8Array | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof URLSearchParams) {
    return new TextEncoder().encode(body.toString());
  }
  return new Uint8Array(await new Response(body).arrayBuffer());
}
