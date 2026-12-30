import { Pool, PoolClient } from "pg";
import { randomUUID as uuid } from "node:crypto";
import {
  ConflictException,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  UnauthorizedException,
} from "@nestjs/common";
import { readFileSync } from "node:fs";
import { hash, key, seal, target } from "./security";
export type Tenant = { id: string; demo: boolean };
export const identity = (id: string) => {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id))
    throw new NotFoundException();
  return id;
};
export class Store {
  pool: Pool;
  constructor(url: string) {
    this.pool = new Pool({
      connectionString: url,
      max: 8,
      connectionTimeoutMillis: 5000,
    });
    this.pool.on("error", (err) =>
      console.error("Idle database connection failed", err.name),
    );
  }

  async migrate() {
    await this.pool.query(readFileSync("schema.sql", "utf8"));
  }
  async tx<T>(fn: (c: PoolClient) => Promise<T>) {
    const c = await this.pool.connect();
    try {
      await c.query("begin");
      const result = await fn(c);
      await c.query("commit");
      return result;
    } catch (e) {
      await c.query("rollback");
      if ((e as any).code === "23505")
        throw new ConflictException("Already registered");
      throw e;
    } finally {
      c.release();
    }
  }
  async authenticate(header = ""): Promise<Tenant> {
    if (!header.startsWith("Bearer ")) throw new UnauthorizedException();
    const {
      rows: [tenant],
    } = await this.pool.query(
      "select id,demo from workspaces where key_hash=$1 and (not demo or created_at>now()-interval '24 hours')",
      [hash(header.slice(7))],
    );
    if (!tenant)
      throw new UnauthorizedException("Workspace expired or invalid API key");
    return tenant;
  }
  async workspace(demo: boolean) {
    return this.tx(async (c) => {
      const id = uuid(),
        apiKey = key("hl");
      await c.query(
        "insert into workspaces(id,key_hash,demo) values($1,$2,$3)",
        [id, hash(apiKey), demo],
      );
      if (demo) {
        await this.add(
          c,
          id,
          "Order fulfilment",
          "inbox://fulfilment",
          3,
          true,
        );
        await this.add(
          c,
          id,
          "Customer notifications",
          "inbox://notifications",
          3,
          false,
        );
      }
      return { id, apiKey, demo };
    });
  }
  async add(
    c: PoolClient,
    workspace: string,
    name: string,
    url: string,
    attempts: number,
    healthy: boolean,
  ) {
    const id = uuid(),
      secret = key("whsec");
    await c.query(
      "insert into endpoints(id,workspace,name,url,secret,limit_attempts,healthy) values($1,$2,$3,$4,$5,$6,$7)",
      [id, workspace, name, url, seal(secret, id), attempts, healthy],
    );
    return { id, name, url, secret };
  }
  async endpoint(t: Tenant, input: any) {
    if (t.demo)
      throw new ForbiddenException(
        "External destinations require a self-hosted workspace.",
      );
    const { name, url, attempts = 5 } = input || {};
    if (
      typeof name !== "string" ||
      !name.trim() ||
      name.length > 60 ||
      typeof url !== "string" ||
      !Number.isInteger(attempts) ||
      attempts < 1 ||
      attempts > 8
    )
      throw new BadRequestException("Supply name, url and 1–8 attempts.");
    return this.tx(async (c) =>
      this.add(c, t.id, name, target(url).href, attempts, true),
    );
  }
  async change(t: Tenant, id: string, op: string) {
    const secret = key("whsec");
    const options: Record<string, string> = {
      pause: "active=false",
      resume: "active=true",
      rotate:
        "previous=secret,previous_until=now()+interval '5 minutes',secret=$3",
    };
    if (t.demo) {
      options.recover = "healthy=true,open_until=null,failures=0";
      options.fail = "healthy=false";
    }
    if (!Object.hasOwn(options, op))
      throw new BadRequestException("Unsupported operation");
    const vals = [t.id, identity(id)];
    if (op === "rotate") vals.push(seal(secret, id));
    const { rowCount } = await this.pool.query(
      "update endpoints set " +
        options[op] +
        " where workspace=$1 and id=$2" +
        (op === "rotate"
          ? " and (previous_until is null or previous_until<now())"
          : ""),
      vals,
    );
    if (!rowCount)
      throw new ConflictException(
        "Endpoint unavailable or rotation already in progress",
      );
    return op === "rotate" ? { id, secret } : { id, op };
  }
  async publish(t: Tenant, k: string, input: any) {
    if (
      typeof k !== "string" ||
      !/^[-a-zA-Z0-9_.:]{1,100}$/.test(k) ||
      typeof input?.type !== "string" ||
      !/^\w[\w.-]{0,79}$/.test(input.type) ||
      !input.data ||
      typeof input.data !== "object" ||
      Array.isArray(input.data)
    )
      throw new BadRequestException(
        "Supply an Idempotency-Key, event type and data object.",
      );
    const payload = { type: input.type, data: input.data };
    const digest = hash(JSON.stringify(payload));
    return this.tx(async (c) => {
      await c.query("select id from workspaces where id=$1 for update", [t.id]);
      const {
        rows: [old],
      } = await c.query(
        "select id,digest from events where workspace=$1 and request_key=$2",
        [t.id, k],
      );
      if (old) {
        if (old.digest !== digest)
          throw new ConflictException(
            "This key already identifies another payload.",
          );
        return { id: old.id, replayed: true };
      }
      if (
        t.demo &&
        (
          await c.query(
            "select 1 from events where workspace=$1 offset 99 limit 1",
            [t.id],
          )
        ).rowCount
      )
        throw new ForbiddenException(
          "Demo limit reached. Start a fresh workspace.",
        );
      const id = uuid(),
        body = JSON.stringify({
          id,
          ...payload,
          createdAt: new Date().toISOString(),
        });
      await c.query(
        "insert into events(id,workspace,request_key,digest,body) values($1,$2,$3,$4,$5)",
        [id, t.id, k, digest, body],
      );
      const { rowCount } = await c.query(
        "insert into deliveries(id,workspace,event_id,endpoint_id) select gen_random_uuid(),workspace,$2,id from endpoints where workspace=$1",
        [t.id, id],
      );
      if (!rowCount)
        throw new ConflictException("Register a destination first.");
      return { id, replayed: false };
    });
  }
  async overview(t: Tenant) {
    const endpoints = await this.pool.query(
      "select id,name,url,healthy,active,open_until,limit_attempts from endpoints where workspace=$1 order by name desc",
      [t.id],
    );
    const { rows } = await this.pool.query(
      `select d.id,d.event_id,d.endpoint_id,d.state,d.count,d.cycle,d.updated_at,d.due,
 e.body::jsonb->>'type' as type,p.name,a.status from deliveries d join events e on d.event_id=e.id join endpoints p on p.id=d.endpoint_id
 left join lateral(select status from attempts where delivery=d.id and cycle=d.cycle order by number desc limit 1) a on true
 where d.workspace=$1 order by d.updated_at desc,d.id limit 200`,
      [t.id],
    );
    return { endpoints: endpoints.rows, deliveries: rows, demo: t.demo };
  }
  async detail(t: Tenant, id: string) {
    const {
      rows: [row],
    } = await this.pool.query(
      `select d.*,e.body,p.name,p.url,coalesce((select json_agg(a order by cycle desc,number desc) from attempts a where a.delivery=d.id),'[]') attempts from deliveries d join events e on d.event_id=e.id join endpoints p on p.id=d.endpoint_id where d.workspace=$1 and d.id=$2`,
      [t.id, identity(id)],
    );
    if (!row) throw new NotFoundException();
    delete row.lease;
    return row;
  }
  async replay(t: Tenant, id: string, cycle: number) {
    if (!Number.isInteger(cycle))
      throw new BadRequestException("Include the current cycle.");
    const { rowCount } = await this.pool.query(
      "update deliveries set state='queued',count=0,cycle=cycle+1,due=now(),updated_at=now() where workspace=$1 and id=$2 and state='dead' and cycle=$3 and ($4=false or cycle<10)",
      [t.id, identity(id), cycle, t.demo],
    );
    if (!rowCount)
      throw new ConflictException(
        "Only the current dead-letter cycle can be replayed.",
      );
    return { id, cycle: cycle + 1 };
  }
}
