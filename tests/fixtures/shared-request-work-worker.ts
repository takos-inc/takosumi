import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { keepRequestWork } from "../../core/shared/request_work.ts";

interface Env {
  readonly SLOW: DurableObjectNamespace<Slow>;
  readonly APP: Fetcher;
}

export class Slow extends DurableObject {
  async start(): Promise<string> {
    await new Promise((resolve) => setTimeout(resolve, 200));
    return "ready";
  }
}

/** Requests of one isolate share one start, as the service composition does. */
const starts = new Map<string, Promise<string>>();

export class App extends WorkerEntrypoint<Env> {
  override fetch(request: Request): Promise<Response> {
    const key = new URL(request.url).search;
    const answer = async () => {
      let start = starts.get(key);
      if (!start) {
        start = (async () => await this.env.SLOW.getByName("slow").start())();
        starts.set(key, start);
      }
      return new Response(await start);
    };
    return key.includes("kept=true") ? keepRequestWork(this.ctx, answer()) : answer();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const client = new AbortController();
    const visit = env.APP.fetch(request.url, { signal: client.signal });
    await new Promise((resolve) => setTimeout(resolve, 50));
    client.abort();
    const left = await visit.then(() => false, () => true);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const next = await Promise.race([
      env.APP.fetch(request.url).then((response) => response.text(), (error) => String(error)),
      new Promise<string>((resolve) => setTimeout(resolve, 3_000, "no answer")),
    ]);
    return Response.json({ left, next });
  },
};
