import { randomUUID } from "node:crypto";
import { Counter, Histogram, register } from "prom-client";
import { Store } from "./store";
import { deliver, Result } from "./delivery";
const attempts = new Counter({
  name: "hooklane_attempts_total",
  help: "Completed attempts",
  labelNames: ["state"],
});
const seconds = new Histogram({
  name: "hooklane_delivery_seconds",
  help: "HTTP duration including DNS",
});
export const metrics = () => register.metrics();
export class Worker {
  constructor(
    private store: Store,
    private send = deliver,
  ) {}
  async claim() {
    return this.store.tx(async (c) => {
      const {
        rows: [job],
      } =
        await c.query(`select d.*,e.body,p.url,p.secret,p.previous,p.previous_until,p.limit_attempts,w.demo from deliveries d
 join events e on d.event_id=e.id join endpoints p on d.endpoint_id=p.id join workspaces w on w.id=d.workspace
 where d.state in ('queued','running','retrying') and d.due<=now() and p.active and p.next_slot<=now() and (p.open_until is null or p.open_until<=now())
 order by d.due,d.id limit 1 for update of d,p skip locked`);
      if (!job) return;
      job.lease = randomUUID();
      await c.query(
        "update deliveries set state='running',lease=$2,due=now()+interval '20 seconds',updated_at=now() where id=$1",
        [job.id, job.lease],
      );
      await c.query(
        "update endpoints set next_slot=now()+interval '200 milliseconds' where id=$1",
        [job.endpoint_id],
      );
      return job;
    });
  }
  async finish(job: any, r: Result) {
    const number = job.count + 1;
    const ok = r.status !== null && r.status >= 200 && r.status < 300;
    const retry =
      r.status === null ||
      [408, 425, 429].includes(r.status) ||
      r.status >= 500;
    const state = ok
      ? "delivered"
      : retry && number < job.limit_attempts
        ? "retrying"
        : "dead";
    const delay =
      (job.demo ? 1 : 5) * 2 ** (number - 1) * (1 + Math.random() * 0.25);
    return this.store.tx(async (c) => {
      const { rowCount } = await c.query(
        `update deliveries set state=$3,lease=null,count=count+1,updated_at=now(),due=now()+$4*interval '1 second'
 where id=$1 and lease=$2 and state='running'`,
        [job.id, job.lease, state, delay],
      );
      if (!rowCount) return false;
      await c.query(
        "insert into attempts(delivery,cycle,number,status,outcome,elapsed_ms) values($1,$2,$3,$4,$5,$6)",
        [job.id, job.cycle, number, r.status, r.outcome, r.elapsed],
      );
      await c.query(
        `update endpoints set failures=case when $2 then failures+1 else 0 end,
 open_until=case when $2 and failures>=4 then now()+interval '30 seconds' else null end where id=$1`,
        [job.endpoint_id, retry],
      );
      attempts.inc({ state });
      seconds.observe(r.elapsed / 1000);
      return true;
    });
  }
  async tick() {
    const job = await this.claim();
    if (!job) return false;
    await this.finish(job, await this.send(job));
    return true;
  }
  start() {
    let stopped = false;
    const loop = async () => {
      while (!stopped) {
        try {
          if (await this.tick()) continue;
        } catch {
          console.error(
            "Worker interrupted. Unfinished leases will be reclaimed.",
          );
        }
        await new Promise((r) => setTimeout(r, 350));
      }
    };
    const loops = [loop(), loop()];
    const clean = setInterval(
      () =>
        this.store.pool
          .query(
            "delete from workspaces where demo and created_at<now()-interval '24 hours'",
          )
          .catch(() => console.error("Demo cleanup failed")),
      3600000,
    );
    return async () => {
      stopped = true;
      clearInterval(clean);
      await Promise.all(loops);
    };
  }
}
