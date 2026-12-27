/** Node/Bun-only, credential-bearing Git probe with a validated DNS address pin. */
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";
import type { GitHttpsProbe } from "../../core/adapters/vault/driver_ports.ts";
import { assertResolvedHostNotBlocked } from "../../runner/lib/policy.ts";

interface Address {
  readonly address: string;
  readonly family: 4 | 6;
}

type PinnedRequest = (input: Parameters<GitHttpsProbe>[0] & Address) => Promise<number>;

/** Resolver/transport seams are for local deterministic tests, never caller authority. */
export function createNodeGitHttpsProbe(options: {
  readonly resolve?: (host: string) => Promise<readonly Address[]>;
  readonly requestPinned?: PinnedRequest;
} = {}): GitHttpsProbe {
  const resolve = options.resolve ?? (async (host: string) =>
    await lookup(host, { all: true, verbatim: true }) as Address[]);
  const requestPinned = options.requestPinned ?? nodePinnedRequest;
  return async (input) => {
    const host = input.url.hostname;
    if (input.url.protocol !== "https:" || isIP(host)) throw new Error("invalid Git HTTPS origin");
    const answers = await resolve(host);
    const validated = await assertResolvedHostNotBlocked(
      host, "Git repository host", async () => answers.map((answer) => answer.address),
    );
    const address = validated[0];
    const answer = answers.find((candidate) => candidate.address === address);
    if (!answer || (answer.family !== 4 && answer.family !== 6)) throw new Error("invalid Git DNS answer");
    // `requestPinned` never performs a second lookup; TLS keeps the URL hostname
    // for certificate validation and SNI, while TCP uses this exact address.
    return await requestPinned({ ...input, address: answer.address, family: answer.family });
  };
}

export const nodeGitHttpsProbe = createNodeGitHttpsProbe();

function nodePinnedRequest(input: Parameters<PinnedRequest>[0]): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(input.url, {
      method: "GET",
      headers: {
        authorization: input.authorization,
        "user-agent": "git/2.40 takosumi-vault-verify",
      },
      signal: input.signal,
      agent: false,
      servername: input.url.hostname,
      family: input.family,
      lookup: (host, _options, callback) => {
        if (host !== input.url.hostname) {
          callback(new Error("Git HTTPS origin changed"), "", 4);
          return;
        }
        callback(null, input.address, input.family);
      },
    }, (response) => {
      const status = response.statusCode ?? 0;
      response.destroy();
      resolve(status);
    });
    req.once("error", reject);
    req.end();
  });
}
