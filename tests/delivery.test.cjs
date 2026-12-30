const { test, before, after } = require("node:test"),
  a = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { Store } = require("../dist/store");
const { Worker } = require("../dist/worker");
const { build, inbox } = require("../dist/main");
const { target, address, sign, verify, unseal } = require("../dist/security");
const { deliver } = require("../dist/delivery");
process.env.DEMO = "1";
process.env.ENCRYPTION_KEY = randomUUID();
process.env.ADMIN_KEY = randomUUID();
process.env.DESTINATION_HOSTS = "hooks.example.org";
a.ok(
  process.env.TEST_DATABASE_URL,
  "Set TEST_DATABASE_URL to a disposable database.",
);
const db = new Store(process.env.TEST_DATABASE_URL);
let api, receiver, url;
const scopes = [];
before(async () => {
  await db.migrate();
  api = await build(db);
  await api.listen(0, "127.0.0.1");
  url = await api.getUrl();
  receiver = await inbox(db);
});
after(async () => {
  await api?.close();
  receiver?.close();
  await db.pool.query("delete from workspaces where id=any($1::uuid[])", [
    scopes,
  ]);
  await db.pool.end();
});
async function call(route, token, body, k) {
  const res = await fetch(url + "/v1/" + route, {
    method: body ? "POST" : "GET",
    headers: {
      authorization: "Bearer " + token,
      ...(body && { "content-type": "application/json" }),
      ...(k && { "idempotency-key": k }),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}
async function workspace(demo = true) {
  const r = await call(demo ? "demo" : "workspaces", process.env.ADMIN_KEY, {});
  a.equal(r.status, 201);
  scopes.push(r.data.id);
  return r.data.apiKey;
}
const event = {
  type: "order.paid",
  data: { id: "A7", currency: "NGN", amount: 120000 },
};
const due = () =>
  db.pool
    .query(
      "update deliveries set due=now() where state<>'delivered' and workspace=any($1::uuid[])",
      [scopes],
    )
    .then(() =>
      db.pool.query(
        "update endpoints set next_slot=now() where workspace=any($1::uuid[])",
        [scopes],
      ),
    );
test("signed body and clock validation", () => {
  const t = String(Math.floor(Date.now() / 1000)),
    s = sign("example", "evt", t, "{}");
  a.ok(verify("example", "evt", t, "{}", s));
  a.ok(!verify("example", "evt", t, '{"edit":true}', s));
  a.ok(!verify("example", "evt", "1", "{}", sign("example", "evt", "1", "{}")));
});
test("only approved HTTPS destinations with public IPs", async () => {
  for (const bad of [
    "http://hooks.example.org",
    "https://hooks.example.org.evil.com",
    "https://x@hooks.example.org",
    "https://hooks.example.org:3030",
    "https://hooks.example.org/?token=bar",
  ])
    a.throws(() => target(bad));
  await a.rejects(address("127.0.0.1"));
  a.equal(target("https://hooks.example.org/receive").pathname, "/receive");
});
test("workspace isolation, atomic fanout, retry, dead letter and one replay", async () => {
  const k = await workspace(),
    other = await workspace();
  a.equal((await call("workspaces", k, {})).status, 401);
  a.equal(
    (
      await call("endpoints", k, {
        url: "https://hooks.example.org",
        name: "Example",
      })
    ).status,
    403,
  );
  a.equal((await call("events", k, event)).status, 400);
  const requests = await Promise.all(
    Array.from({ length: 16 }, () => call("events", k, event, "order-paid")),
  );
  a.equal(
    requests.filter((r) => r.status === 202 && !r.data.replayed).length,
    1,
  );
  a.equal(new Set(requests.map((r) => r.data.id)).size, 1);
  a.equal(
    (
      await call(
        "events",
        k,
        { ...event, data: { id: "changed" } },
        "order-paid",
      )
    ).status,
    409,
  );
  const workers = Array.from({ length: 6 }, () => new Worker(db));
  const run = async () => {
    await due();
    return (await Promise.all(workers.map((w) => w.tick()))).filter(Boolean)
      .length;
  };
  a.equal(await run(), 2);
  const list = async () => (await call("deliveries", k)).data.deliveries;
  const rows = await list();
  a.equal(rows.length, 2);
  a.equal(rows.find((r) => r.state === "delivered").status, 204);
  const fail = rows.find((r) => r.state === "retrying");
  a.equal(fail.status, 503);
  const route = "deliveries/" + fail.id;
  a.equal((await call(route, other)).status, 404);
  a.equal(await run(), 1);
  a.equal(await run(), 1);
  a.equal((await call(route, k)).data.state, "dead");
  a.equal(
    (await call("endpoints/" + fail.endpoint_id + "/recover", k, {})).status,
    200,
  );
  const replays = await Promise.all(
    [0, 1].map(() => call(route + "/replay", k, { cycle: 0 })),
  );
  a.deepEqual(replays.map((x) => x.status).sort(), [202, 409]);
  a.equal(await run(), 1);
  const detail = (await call(route, k)).data;
  a.equal(detail.state, "delivered");
  a.deepEqual(
    detail.attempts.map((x) => x.status),
    [204, 503, 503, 503],
  );
  a.equal(detail.event_id, requests[0].data.id);
});
test("lease recovery fences stale workers, rotation, pause and circuit breaker", async () => {
  const k = await workspace(false);
  a.equal((await call("events", k, event, "retry")).status, 409);
  const endpoint = (
    await call("endpoints", k, {
      name: "Fulfilment",
      url: "https://hooks.example.org/receive",
      attempts: 8,
    })
  ).data;
  const change = (op) => call("endpoints/" + endpoint.id + "/" + op, k, {});
  await change("pause");
  a.equal((await call("events", k, event, "retry")).data.replayed, false);
  const w = new Worker(db, async () => ({
    status: 503,
    outcome: "rejected",
    elapsed: 5,
  }));
  a.equal(await w.tick(), false);
  await change("resume");
  const old = await w.claim();
  a.equal(await w.claim(), undefined);
  await change("rotate");
  await due();
  const fresh = await w.claim();
  a.equal(unseal(fresh.previous, endpoint.id), endpoint.secret);
  a.equal(
    await w.finish(old, { status: 204, outcome: "accepted", elapsed: 2 }),
    false,
  );
  await w.finish(fresh, { status: 503, outcome: "rejected", elapsed: 10 });
  for (let i = 0; i < 4; i++) {
    await due();
    a.equal(await w.tick(), true);
  }
  await due();
  a.equal(await w.tick(), false);
  a.ok((await call("deliveries", k)).data.endpoints[0].open_until);
});
