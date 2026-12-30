const { test } = require("node:test"),
  a = require("node:assert/strict");
const { JSDOM } = require("jsdom");
const { Store } = require("../dist/store"),
  { build, inbox } = require("../dist/main"),
  { Worker } = require("../dist/worker");
const { randomUUID } = require("node:crypto");
test("console publishes signed requests, restores an offline destination and replays", async (t) => {
  a.ok(process.env.TEST_DATABASE_URL);
  process.env.ENCRYPTION_KEY = randomUUID();
  process.env.DEMO = "1";
  const db = new Store(process.env.TEST_DATABASE_URL);
  await db.migrate();
  const app = await build(db),
    receiver = await inbox(db);
  t.after(async () => {
    await app.close();
    receiver.close();
    await db.pool.end();
  });
  await app.listen(0, "127.0.0.1");
  const url = await app.getUrl();
  const page = new JSDOM(await (await fetch(url)).text(), {
    url,
    runScripts: "outside-only",
  });
  const w = page.window,
    d = w.document;
  t.after(() => w.close());
  w.fetch = (path, opts) => fetch(new URL(path, url), opts);
  w.matchMedia = () => ({ matches: false });
  w.eval(await (await fetch(url + "/app.js")).text());
  async function wait(check) {
    for (let i = 0; i < 180; i++) {
      if (check()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    a.fail(d.body.textContent.slice(0, 600));
  }
  await wait(() => d.querySelectorAll(".item").length === 2);
  const tenant = await db.authenticate(
    "Bearer " + w.sessionStorage.getItem("hooklane"),
  );
  const worker = new Worker(db);
  for (let i = 0; i < 4; i++) {
    await db.pool.query("update deliveries set due=now() where workspace=$1", [
      tenant.id,
    ]);
    await db.pool.query(
      "update endpoints set next_slot=now() where workspace=$1",
      [tenant.id],
    );
    a.equal(await worker.tick(), true);
  }
  const refresh = () =>
    d.querySelector("#search").dispatchEvent(new w.Event("input"));
  refresh();
  await wait(() => d.querySelector("#detail .primary"));
  d.querySelector("#detail .primary").click();
  await wait(() => d.querySelector("#detail .badge.queued"));
  await db.pool.query(
    "update endpoints set next_slot=now() where workspace=$1",
    [tenant.id],
  );
  a.equal(await worker.tick(), true);
  refresh();
  await wait(() => d.querySelector("#detail .success"));
  a.equal(d.querySelectorAll(".attempt").length, 4);
  for (const path of [
    "/health",
    "/docs",
    "/swagger-ui-bundle.js",
    "/swagger-ui.css",
    "/style.css",
    "/font.woff2",
  ])
    a.equal((await fetch(url + path)).status, 200);
  await require("@apidevtools/swagger-parser").validate(
    await (await fetch(url + "/openapi.json")).json(),
  );
  await db.pool.query("delete from workspaces where id=$1", [tenant.id]);
});
