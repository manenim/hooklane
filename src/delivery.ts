import * as http from "node:http";
import * as https from "node:https";
import { performance } from "node:perf_hooks";
import { address, sign, unseal, target } from "./security";
export type Result = {
  status: number | null;
  elapsed: number;
  outcome: string;
};
export async function deliver(job: any): Promise<Result> {
  const begin = performance.now();
  let request: http.ClientRequest | undefined;
  async function attempt(): Promise<number> {
    const local = job.url.startsWith("inbox://");
    const u = local
      ? new URL(
          "http://127.0.0.1:" +
            process.env.RECEIVER_PORT +
            "/internal/" +
            job.endpoint_id,
        )
      : target(job.url);
    const pinned = local ? "127.0.0.1" : await address(u.hostname);
    if (performance.now() - begin >= 4900) throw Error();
    const now = String(Math.floor(Date.now() / 1000));
    const keys = [job.secret];
    if (job.previous && new Date(job.previous_until).getTime() > Date.now())
      keys.push(job.previous);
    const signatures = keys.map((k) =>
      sign(unseal(k, job.endpoint_id), job.event_id, now, job.body),
    );
    return new Promise((resolve, reject) => {
      // Connect to the checked address. Preserve TLS hostname verification and do not follow redirects.
      request = (local ? http : https).request(
        {
          hostname: pinned,
          servername: u.hostname,
          port: local ? Number(u.port) : 443,
          agent: false,
          method: "POST",
          path: u.pathname,
          headers: {
            host: u.host,
            "content-type": "application/json",
            "user-agent": "Hooklane/0.1",
            "webhook-id": job.event_id,
            "webhook-timestamp": now,
            "webhook-signature": signatures.join(" "),
            "content-length": Buffer.byteLength(job.body),
          },
        },
        (res) => {
          resolve(res.statusCode || 500);
          res.destroy();
        },
      );
      request.on("error", reject);
      request.end(job.body);
    });
  }
  let timer: NodeJS.Timeout | undefined;
  let status: number | null = null,
    outcome = "connection_error";
  try {
    status = await Promise.race([
      attempt(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          request?.destroy();
          reject(Error("timeout"));
        }, 5000);
      }),
    ]);
    outcome = status >= 200 && status < 300 ? "accepted" : "rejected";
  } catch (e) {
    if ((e as Error).message === "timeout") outcome = "timeout";
  } finally {
    clearTimeout(timer);
  }
  return { status, outcome, elapsed: Math.round(performance.now() - begin) };
}
