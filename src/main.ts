import "reflect-metadata";
import {
  Controller,
  Module,
  Post,
  Get,
  Headers,
  Body,
  Param,
  HttpCode,
  ForbiddenException,
  UnauthorizedException,
} from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import {
  FastifyAdapter,
  NestFastifyApplication,
} from "@nestjs/platform-fastify";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { Store } from "./store";
import { Worker, metrics } from "./worker";
import { verify, unseal, equal } from "./security";
function admin(header: string) {
  if (
    !process.env.ADMIN_KEY ||
    !equal(header || "", "Bearer " + process.env.ADMIN_KEY)
  )
    throw new UnauthorizedException();
}
@Controller()
class Api {
  constructor(private db: Store) {}
  @Get("health") async health() {
    await this.db.pool.query("select 1");
    return { status: "ready" };
  }
  @Get("metrics") async stats(@Headers("authorization") h: string) {
    admin(h);
    return metrics();
  }
  @Post("v1/workspaces") async create(@Headers("authorization") h: string) {
    admin(h);
    return this.db.workspace(false);
  }
  @Post("v1/demo") demo() {
    if (process.env.DEMO !== "1") throw new ForbiddenException();
    return this.db.workspace(true);
  }
  @Post("v1/endpoints") async add(
    @Headers("authorization") h: string,
    @Body() b: any,
  ) {
    return this.db.endpoint(await this.db.authenticate(h), b);
  }
  @Post("v1/endpoints/:id/:op") @HttpCode(200) async change(
    @Headers("authorization") h: string,
    @Param("id") id: string,
    @Param("op") op: string,
  ) {
    return this.db.change(await this.db.authenticate(h), id, op);
  }
  @Post("v1/events") @HttpCode(202) async publish(
    @Headers("authorization") h: string,
    @Headers("idempotency-key") k: string,
    @Body() b: any,
  ) {
    return this.db.publish(await this.db.authenticate(h), k, b);
  }
  @Get("v1/deliveries") async list(@Headers("authorization") h: string) {
    return this.db.overview(await this.db.authenticate(h));
  }
  @Get("v1/deliveries/:id") async item(
    @Headers("authorization") h: string,
    @Param("id") id: string,
  ) {
    return this.db.detail(await this.db.authenticate(h), id);
  }
  @Post("v1/deliveries/:id/replay") @HttpCode(202) async replay(
    @Headers("authorization") h: string,
    @Param("id") id: string,
    @Body() b: any,
  ) {
    return this.db.replay(await this.db.authenticate(h), id, b?.cycle);
  }
}
@Module({})
class App {}
export async function build(store: Store) {
  const adapter = new FastifyAdapter({ bodyLimit: 32768 });
  const server = adapter.getInstance();
  const buckets = new Map<string, number>();
  let minute = 0;
  server.addHook("onRequest", async (req, res) => {
    res
      .header("X-Content-Type-Options", "nosniff")
      .header("Referrer-Policy", "no-referrer")
      .header("Cache-Control", "no-store")
      .header(
        "Content-Security-Policy",
        "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      );
    if (req.url.startsWith("/v1/")) {
      const m = Math.floor(Date.now() / 60000);
      if (m !== minute) {
        minute = m;
        buckets.clear();
      }
      const demo = req.url.split("?")[0] === "/v1/demo";
      const k = req.ip + (demo ? "demo" : "api");
      const n = 1 + (buckets.get(k) || 0);
      buckets.set(k, n);
      if (n > (demo ? 30 : 1200))
        return res
          .code(429)
          .header("Retry-After", "60")
          .send({ message: "Request limit reached. Retry in a minute." });
    }
  });
  const assets: Record<string, string> = {
    "/": "index.html",
    "/style.css": "style.css",
    "/app.js": "app.js",
    "/docs": "docs.html",
    "/openapi.json": "openapi.json",
    "/font.woff2": "font.woff2",
    "/OFL.txt": "OFL.txt",
    "/swagger-ui.css": "swagger-ui.css",
    "/swagger-ui-bundle.js": "swagger-ui-bundle.js",
    "/docs.js": "docs.js",
  };
  for (const [route, file] of Object.entries(assets)) {
    const type =
      (
        {
          html: "text/html; charset=utf-8",
          css: "text/css",
          js: "application/javascript",
          woff2: "font/woff2",
          json: "application/json",
        } as Record<string, string>
      )[file.split(".").pop()!] || "text/plain";
    server.get(route, async (_, res) =>
      res
        .type(type)
        .send(
          readFileSync(
            (file.startsWith("swagger-")
              ? "node_modules/swagger-ui-dist/"
              : "public/") + file,
          ),
        ),
    );
  }
  server.get("/config.json", async () => ({ demo: process.env.DEMO === "1" }));
  const app = await NestFactory.create<NestFastifyApplication>(
    {
      module: App,
      controllers: [Api],
      providers: [{ provide: Store, useValue: store }],
    },
    adapter,
    { logger: ["error"] },
  );
  return app;
}
export async function inbox(db: Store) {
  const receiver = createServer(async (req, res) => {
    const reply = (code: number) => {
      res.writeHead(code);
      res.end();
    };
    try {
      const id = req.url?.match(/^\/internal\/([a-f0-9-]{36})$/)?.[1];
      if (!id || req.method !== "POST") return reply(404);
      const {
        rows: [p],
      } = await db.pool.query(
        "select secret,healthy from endpoints where id=$1 and url like 'inbox://%'",
        [id],
      );
      if (!p) return reply(404);
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 40000) return reply(413);
      }
      const h = (s: string) => String(req.headers["webhook-" + s] || "");
      if (
        !verify(
          unseal(p.secret, id),
          h("id"),
          h("timestamp"),
          body,
          h("signature"),
        )
      )
        return reply(401);
      reply(p.healthy ? 204 : 503);
    } catch {
      reply(500);
    }
  });
  await new Promise<void>((resolve, reject) => {
    receiver.once("error", reject);
    receiver.listen(0, "127.0.0.1", resolve);
  });
  process.env.RECEIVER_PORT = String((receiver.address() as any).port);
  return receiver;
}
async function run() {
  if (
    !process.env.DATABASE_URL ||
    !process.env.ENCRYPTION_KEY ||
    process.env.ENCRYPTION_KEY.length < 32
  )
    throw Error("Set DATABASE_URL and ENCRYPTION_KEY.");
  const db = new Store(process.env.DATABASE_URL);
  await db.migrate();
  const api = process.env.ROLE !== "worker" ? await build(db) : null;
  if (api)
    await api.listen(
      Number(process.env.PORT || 3300),
      process.env.HOST || "127.0.0.1",
    );
  const local = process.env.DEMO === "1" ? await inbox(db) : null;
  const stop = process.env.ROLE !== "api" ? new Worker(db).start() : null;
  const shutdown = async () => {
    await api?.close();
    await stop?.();
    local?.close();
    await db.pool.end();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
if (require.main === module)
  run().catch((e) => {
    console.error("Startup failed", e.code || e.name);
    process.exit(1);
  });
