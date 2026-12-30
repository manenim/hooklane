const { test } = require("node:test"),
  a = require("node:assert/strict"),
  https = require("node:https");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os"),
  { join } = require("node:path");
const { randomUUID } = require("node:crypto");
const security = require("../dist/security"),
  { deliver } = require("../dist/delivery");
test("HTTPS transport preserves SNI and exact bytes, signs twice during rotation and refuses redirects", async (t) => {
  process.env.DESTINATION_HOSTS = "hooks.example.org";
  process.env.ENCRYPTION_KEY = randomUUID();
  const dir = mkdtempSync(join(tmpdir(), "hooklane-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(
    "openssl",
    [
      "req",
      "-new",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      "key.pem",
      "-out",
      "cert.pem",
      "-days",
      "1",
      "-subj",
      "/CN=hooks.example.org",
      "-addext",
      "subjectAltName=DNS:hooks.example.org",
    ],
    { cwd: dir, stdio: "ignore" },
  );
  const cert = readFileSync(join(dir, "cert.pem"));
  const requests = [];
  const server = https.createServer(
    { cert, key: readFileSync(join(dir, "key.pem")) },
    async (req, res) => {
      let raw = "";
      req.setEncoding("utf8");
      for await (const chunk of req) raw += chunk;
      requests.push({
        raw,
        headers: req.headers,
        path: req.url,
        sni: req.socket.servername,
      });
      res.writeHead(307, { Location: "/forbidden" });
      res.end();
    },
  );
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const real = https.request;
  // Test-only address and port overrides keep the TLS exercise on loopback.
  t.mock.method(security, "address", async () => "127.0.0.1");
  t.mock.method(https, "request", (options, cb) =>
    real({ ...options, port: server.address().port, ca: cert }, cb),
  );
  const id = randomUUID(),
    event = randomUUID(),
    body = JSON.stringify({ id: event, data: { currency: "₦" } });
  const result = await deliver({
    endpoint_id: id,
    url: "https://hooks.example.org/receive",
    event_id: event,
    body,
    secret: security.seal("current", id),
    previous: security.seal("prior", id),
    previous_until: new Date(Date.now() + 30000),
  });
  a.equal(result.status, 307);
  a.equal(requests.length, 1);
  const { headers, raw, sni, path } = requests[0];
  a.equal(raw, body);
  a.equal(path, "/receive");
  a.equal(sni, "hooks.example.org");
  a.equal(headers.host, sni);
  for (const key of ["current", "prior"])
    a.ok(
      security.verify(
        key,
        event,
        headers["webhook-timestamp"],
        raw,
        headers["webhook-signature"],
      ),
    );
});
