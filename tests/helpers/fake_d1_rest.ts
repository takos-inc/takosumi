import { Database, type SQLQueryBindings } from "bun:sqlite";

interface Query { readonly sql: string; readonly params?: readonly SQLQueryBindings[] }
/** `hang` never answers; `lost` runs the request and then loses the answer. */
export type D1Fault = "hang" | "lost" | "refused" | "unavailable" | undefined;
export interface FakeD1Request { readonly action: string; readonly sql: string }

/** D1's REST API over local SQLite: query, import, metadata, and Time Travel as
 * a whole-database snapshot restored in place. */
export class FakeD1Account {
  readonly #databases = new Map<string, { readonly name: string; db: Database }>();
  readonly #bookmarks = new Map<string, Uint8Array>();
  readonly #uploads = new Map<string, string>();
  #running: string | undefined;
  /** Polls that answer "still running" before an import completes. */
  pendingPolls = 0;
  readonly requests: FakeD1Request[] = [];
  fault: (request: FakeD1Request) => D1Fault = () => undefined;

  create(id: string, name: string): Database {
    const db = new Database(":memory:");
    this.#databases.set(id, { name, db });
    return db;
  }
  db(id: string): Database {
    return this.#databases.get(id)!.db;
  }
  bookmark(id: string): string {
    const name = `bookmark-${this.#bookmarks.size + 1}`;
    this.#bookmarks.set(name, this.db(id).serialize());
    return name;
  }
  restore(id: string, bookmark: string): void {
    this.#databases.get(id)!.db = Database.deserialize(this.#bookmarks.get(bookmark)!);
  }

  readonly fetch: typeof globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      if (url.hostname === "upload.example.test") {
        return await this.#serve({ action: "upload", sql: String(init?.body) }, init, () => {
          this.#uploads.set(url.pathname.slice(1), String(init?.body));
          return new Response(null, { headers: { etag: `"${url.pathname.slice(1)}"` } });
        });
      }
      const [, id, operation] = /\/d1\/database\/([^/]+)(?:\/(query|import))?$/u.exec(url.pathname)!;
      const entry = this.#databases.get(id!)!;
      if (!operation) return Response.json({ success: true, result: { uuid: id, name: entry.name } });
      const body = JSON.parse(String(init?.body));
      if (operation === "query") {
        const queries: readonly Query[] = body.batch ?? [body];
        return await this.#serve({ action: "query", sql: queries.map((query) => query.sql).join(";\n") }, init, () => {
          try {
            return Response.json({ success: true, result: this.#run(entry.db, queries) });
          } catch {
            return Response.json({ success: false, errors: [{ code: 7500 }] }, { status: 400 });
          }
        });
      }
      const sql = this.#uploads.get(body.etag) ?? "";
      return await this.#serve({ action: body.action, sql }, init, () => {
        const result = (value: unknown) => Response.json({ success: true, result: value });
        if (body.action === "init") {
          return result({ filename: body.etag, upload_url: `https://upload.example.test/${body.etag}` });
        }
        if (body.action === "ingest") {
          try {
            entry.db.exec(`begin immediate;\n${sql}\ncommit;`);
          } catch (error) {
            if (entry.db.inTransaction) entry.db.exec("rollback");
            return result({ status: "error", success: false, error: String(error) });
          }
          if (this.pendingPolls === 0) return result({ status: "complete", success: true });
          this.#running = `${this.pendingPolls}`;
          return result({ status: "active", success: true, at_bookmark: this.#running });
        }
        if (!this.#running) return result({ success: false, error: "Not currently importing anything." });
        const left = Number(this.#running) - 1;
        this.#running = left > 0 ? String(left) : undefined;
        return result(left > 0 ? { status: "active", success: true, at_bookmark: String(left) } : { status: "complete", success: true });
      });
    },
    { preconnect: fetch.preconnect },
  );

  /** Forget a running import, as when it ended between two polls. */
  forgetImport(): void {
    this.#running = undefined;
  }

  async #serve(request: FakeD1Request, init: RequestInit | undefined, answer: () => Response): Promise<Response> {
    this.requests.push(request);
    const fault = this.fault(request);
    if (fault === "hang") {
      return await new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    }
    if (fault === "refused") return Response.json({ success: false }, { status: 403 });
    if (fault === "unavailable") return new Response("upstream error", { status: 502 });
    const response = answer();
    if (fault === "lost") throw new Error("socket closed");
    return response;
  }

  #run(db: Database, queries: readonly Query[]): unknown[] {
    const run = () => queries.map((query) => ({ success: true, results: db.query(query.sql).all(...(query.params ?? [])) }));
    return queries.length > 1 ? db.transaction(run).immediate() : run();
  }
}
