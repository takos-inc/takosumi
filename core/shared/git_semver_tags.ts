/**
 * Runtime-neutral public HTTPS Git SemVer tag discovery (`info/refs?service=git-upload-pack`).
 *
 * Allows Cloudflare Workers to resolve the highest public stable SemVer tag of
 * a public HTTPS repository directly over Git Smart HTTP (or dumb HTTP) without
 * spawning an OpenTofu Runner container, preventing free-tier container spawn
 * exhaustion while enforcing strict public-HTTPS SSRF, redirect, byte-size,
 * and timeout bounds.
 */
import {
  assertHostNotBlocked,
  BlockedHostError,
} from "takosumi-contract/reference/host-blocklist";

export const STABLE_TAG_DISCOVERY_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
export const STABLE_TAG_DISCOVERY_MAX_CANDIDATES = 10_000;
const DEFAULT_DISCOVERY_TIMEOUT_MS = 15_000;
const MAX_REDIRECT_HOPS = 3;
const STABLE_TAG_DISCOVERY_MAX_TRANSIENT_RETRIES = 2;
const STABLE_TAG_DISCOVERY_RETRY_BASE_MS = 250;

export interface StableSemverTagResolution {
  readonly tag: string;
  readonly commit: string;
  /** Highest stable tag that resolves to the supplied installed commit. */
  readonly currentTag?: string;
  /** Present only when the installed commit has a comparable stable tag. */
  readonly newerThanCurrent?: boolean;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Decodes Git Smart HTTP v1 pkt-line `info/refs?service=git-upload-pack`
 * advertisements into `ls-remote`-style `<oid> <ref>` lines. Parses 4-hex
 * pkt-line lengths over raw UTF-8 bytes before decoding so multi-byte ref
 * names (e.g. `refs/heads/日本語`) never desync packet offsets. Falls back to
 * passing plain dumb-HTTP `<oid>\t<ref>` responses through unchanged.
 */
export function parseGitSmartHttpInfoRefs(body: Uint8Array | string): string {
  const bytes = typeof body === "string" ? encoder.encode(body) : body;
  if (bytes.byteLength < 4 || !isFourAsciiHex(bytes, 0)) {
    return decoder.decode(bytes);
  }
  const lines: string[] = [];
  let offset = 0;
  while (offset + 4 <= bytes.byteLength) {
    if (!isFourAsciiHex(bytes, offset)) {
      return decoder.decode(bytes);
    }
    const packetLen = parseFourAsciiHex(bytes, offset);
    if (packetLen === 0) {
      offset += 4;
      continue;
    }
    if (packetLen < 4 || offset + packetLen > bytes.byteLength) {
      return decoder.decode(bytes);
    }
    const payloadBytes = bytes.subarray(offset + 4, offset + packetLen);
    offset += packetLen;
    if (payloadBytes.byteLength > 0 && payloadBytes[0] === 0x23 /* '#' */) {
      continue;
    }
    const nulIndex = payloadBytes.indexOf(0);
    const refBytes =
      nulIndex >= 0 ? payloadBytes.subarray(0, nulIndex) : payloadBytes;
    const refPart = decoder.decode(refBytes).trim();
    if (refPart.length > 0) {
      lines.push(refPart);
    }
  }
  return lines.join("\n");
}

function isFourAsciiHex(bytes: Uint8Array, offset: number): boolean {
  for (let i = 0; i < 4; i += 1) {
    const b = bytes[offset + i]!;
    const isDigit = b >= 0x30 && b <= 0x39;
    const isLower = b >= 0x61 && b <= 0x66;
    const isUpper = b >= 0x41 && b <= 0x46;
    if (!isDigit && !isLower && !isUpper) return false;
  }
  return true;
}

function parseFourAsciiHex(bytes: Uint8Array, offset: number): number {
  return Number.parseInt(decoder.decode(bytes.subarray(offset, offset + 4)), 16);
}

/**
 * Resolves the highest public stable SemVer Git tag from `git ls-remote --tags`
 * or decoded Smart HTTP ref advertisement lines. Accepts `vX.Y.Z` and `X.Y.Z`,
 * prefers peeled annotated tag commits (`^{}`), and rejects ambiguous versions
 * (e.g. both `v1.2.3` and `1.2.3` present simultaneously).
 */
export function resolveHighestStableSemverTag(
  stdout: string,
  currentCommit?: string,
): StableSemverTagResolution {
  if (currentCommit !== undefined && !/^[0-9a-f]{40}$|^[0-9a-f]{64}$/iu.test(currentCommit)) {
    throw new Error("current commit must be an immutable Git commit");
  }
  const refs = new Map<string, { direct?: string; peeled?: string }>();
  for (const line of stdout.split(/\r?\n/u)) {
    const [rawCommit, rawRef] = line.trim().split(/\s+/u, 2);
    if (
      !rawCommit ||
      !rawRef ||
      !/^[0-9a-f]{40}$|^[0-9a-f]{64}$/iu.test(rawCommit)
    ) {
      continue;
    }
    const match =
      /^refs\/tags\/(v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*))(\^\{\})?$/u.exec(
        rawRef,
      );
    if (!match) continue;
    if (
      refs.size >= STABLE_TAG_DISCOVERY_MAX_CANDIDATES &&
      !refs.has(match[1]!)
    ) {
      throw new Error("repository has too many stable SemVer tags");
    }
    const tag = match[1]!;
    const current = refs.get(tag) ?? {};
    if (match[5]) current.peeled = rawCommit.toLowerCase();
    else current.direct = rawCommit.toLowerCase();
    refs.set(tag, current);
  }
  const candidates = [...refs.entries()].map(([tag, commits]) => {
    const match = /^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u.exec(
      tag,
    )!;
    return {
      tag,
      version: [
        BigInt(match[1]!),
        BigInt(match[2]!),
        BigInt(match[3]!),
      ] as const,
      commit: commits.peeled ?? commits.direct!,
    };
  });
  if (candidates.length === 0) {
    throw new Error("repository has no stable SemVer tag");
  }
  const normalized = new Map<string, string[]>();
  for (const candidate of candidates) {
    const key = candidate.version.join(".");
    const tags = normalized.get(key) ?? [];
    tags.push(candidate.tag);
    normalized.set(key, tags);
  }
  const ambiguous = [...normalized.entries()].find(
    ([, tags]) => tags.length > 1,
  );
  if (ambiguous) {
    throw new Error(
      `stable SemVer is ambiguous (${ambiguous[1].sort().join(", ")})`,
    );
  }
  candidates.sort((left, right) => compareSemver(right.version, left.version));
  const highest = candidates[0]!;
  const current = currentCommit === undefined
    ? undefined
    : candidates.find((candidate) => candidate.commit === currentCommit.toLowerCase());
  return {
    tag: highest.tag,
    commit: highest.commit,
    ...(current ? {
      currentTag: current.tag,
      newerThanCurrent: highest.commit !== current.commit &&
        compareSemver(highest.version, current.version) > 0,
    } : {}),
  };
}

/**
 * Resolves the highest public stable SemVer tag of a public HTTPS Git
 * repository directly via Git Smart HTTP `GET <repo>/info/refs?service=git-upload-pack`
 * without spawning a Runner container.
 */
export async function resolvePublicHttpsStableSemverTag(input: {
  readonly url: string;
  readonly currentCommit?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly random?: () => number;
}): Promise<StableSemverTagResolution> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const sleepImpl = input.sleepImpl ?? abortableSleep;
  const random = input.random ?? Math.random;
  const repoUrl = parseValidatedPublicHttpsGitUrl(input.url);
  const cleanedPath = repoUrl.pathname.replace(/\/+$/u, "");
  const initialTargetUrl = `${repoUrl.origin}${cleanedPath}/info/refs?service=git-upload-pack`;

  const timeoutMs = Math.min(
    DEFAULT_DISCOVERY_TIMEOUT_MS,
    Math.max(1, input.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS),
  );
  const deadlineMs = Date.now() + timeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let lastError: unknown;
    for (
      let attempt = 0;
      attempt <= STABLE_TAG_DISCOVERY_MAX_TRANSIENT_RETRIES;
      attempt += 1
    ) {
      let targetUrl = initialTargetUrl;
      let retryableFailure = false;
      try {
        let response: Response | undefined;
        for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
          response = await fetchImpl(targetUrl, {
            method: "GET",
            redirect: "manual",
            headers: {
              "user-agent": "git/2.45.0",
              accept:
                "application/x-git-upload-pack-advertisement, text/plain",
            },
            signal: controller.signal,
          });
          if (response.type === "opaqueredirect") {
            await response.body?.cancel().catch(() => undefined);
            throw new Error(
              "public Git tag discovery received an unsafe redirect",
            );
          }
          if (
            response.status === 301 ||
            response.status === 302 ||
            response.status === 303 ||
            response.status === 307 ||
            response.status === 308
          ) {
            await response.body?.cancel().catch(() => undefined);
            if (hop >= MAX_REDIRECT_HOPS) {
              throw new Error(
                "public Git tag discovery exceeded redirect limit",
              );
            }
            const location = response.headers.get("location");
            if (!location) {
              throw new Error(
                "public Git tag discovery redirect missing location",
              );
            }
            const redirected = new URL(location, targetUrl);
            assertPublicHttpsTargetUrl(redirected);
            targetUrl = redirected.toString();
            continue;
          }
          break;
        }
        if (!response || !response.ok) {
          const status = response?.status;
          await response?.body?.cancel().catch(() => undefined);
          if (isTransientGitSmartHttpStatus(status)) {
            retryableFailure = true;
            lastError = new Error("public Git tag discovery failed");
          } else {
            throw new Error("public Git tag discovery failed");
          }
        } else {
          const rawBytes = await readBoundedBytes(
            response,
            STABLE_TAG_DISCOVERY_MAX_OUTPUT_BYTES,
          );
          const decoded = parseGitSmartHttpInfoRefs(rawBytes);
          return resolveHighestStableSemverTag(decoded, input.currentCommit);
        }
      } catch (error) {
        if (
          !controller.signal.aborted &&
          isTransientGitSmartHttpNetworkError(error)
        ) {
          retryableFailure = true;
          lastError = error;
        } else {
          throw error;
        }
      }
      if (
        !retryableFailure ||
        attempt >= STABLE_TAG_DISCOVERY_MAX_TRANSIENT_RETRIES ||
        controller.signal.aborted
      ) {
        break;
      }
      const delayMs = jitteredRetryDelayMs(
        STABLE_TAG_DISCOVERY_RETRY_BASE_MS,
        attempt,
        random,
      );
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= delayMs) break;
      await sleepImpl(delayMs, controller.signal);
    }
    throw lastError ?? new Error("public Git tag discovery failed");
  } finally {
    clearTimeout(timer);
  }
}

function isTransientGitSmartHttpStatus(status: number | undefined): boolean {
  return (
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

function isTransientGitSmartHttpNetworkError(error: unknown): boolean {
  if (error instanceof BlockedHostError) return false;
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError") return false;
  // Never retry deterministic validation, redirect, size, or parse errors.
  if (
    /unsafe redirect|redirect limit|redirect missing location|public HTTPS Git URL|blocked host|exceeds the safe limit|no stable SemVer tag|ambiguous|too many stable SemVer tags/iu.test(
      error.message,
    )
  ) {
    return false;
  }
  return (
    error instanceof TypeError ||
    /fetch failed|network|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|temporarily unavailable|service unavailable|timed?\s*out/iu.test(
      error.message,
    )
  );
}

function jitteredRetryDelayMs(
  baseMs: number,
  attempt: number,
  random: () => number,
): number {
  const cap = baseMs * 3 ** Math.max(0, attempt);
  const raw = random();
  const sample = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.5;
  return Math.max(1, Math.round(cap * (0.5 + 0.5 * sample)));
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException("Aborted", "AbortError"),
    );
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException("Aborted", "AbortError"),
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseValidatedPublicHttpsGitUrl(raw: string): URL {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 2048 ||
    /[\s\r\n\0\\]/u.test(trimmed)
  ) {
    throw new Error("stable tag resolution requires a public HTTPS Git URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("stable tag resolution requires a public HTTPS Git URL");
  }
  if (parsed.search || parsed.hash || parsed.pathname === "/") {
    throw new Error("stable tag resolution requires a public HTTPS Git URL");
  }
  assertPublicHttpsTargetUrl(parsed);
  return parsed;
}

function assertPublicHttpsTargetUrl(url: URL): void {
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("stable tag resolution requires a public HTTPS Git URL");
  }
  const host = url.hostname.toLowerCase();
  if (
    !host ||
    host.endsWith(".") ||
    !host.includes(".") ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    throw new Error("stable tag resolution requires a public HTTPS Git URL");
  }
  try {
    assertHostNotBlocked(host, "source URL host");
  } catch (error) {
    if (error instanceof BlockedHostError) {
      throw new Error("stable tag resolution requires a public HTTPS Git URL");
    }
    throw error;
  }
}

async function readBoundedBytes(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!response.body) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw new Error("public Git tag discovery output exceeds the safe limit");
    }
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(
          "public Git tag discovery output exceeds the safe limit",
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function compareSemver(
  left: readonly [bigint, bigint, bigint],
  right: readonly [bigint, bigint, bigint],
): number {
  for (let index = 0; index < 3; index += 1) {
    if (left[index]! < right[index]!) return -1;
    if (left[index]! > right[index]!) return 1;
  }
  return 0;
}
