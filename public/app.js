"use strict";
const $ = (id) => document.getElementById(id);
let token = sessionStorage.getItem("hooklane"),
  demo = false,
  rows = [],
  points = [],
  selected = "",
  filter = "All",
  generation = 0,
  ready = false;
const label = {
  queued: "Queued",
  running: "Sending",
  retrying: "Retrying",
  dead: "Dead letter",
  delivered: "Delivered",
};
function el(tag, text, css) {
  const item = document.createElement(tag);
  if (text != null) item.textContent = text;
  if (css) item.className = css;
  return item;
}
function button(text, fn, css) {
  const b = el("button", text, css);
  b.type = "button";
  b.onclick = async () => {
    b.disabled = true;
    try {
      await fn();
    } catch (e) {
      error(e);
    } finally {
      b.disabled = false;
    }
  };
  return b;
}
function error(e) {
  $("error").hidden = false;
  $("error").textContent = e.message;
}
async function api(path, data, k, auth = token) {
  const response = await fetch("/v1/" + path, {
    method: data ? "POST" : "GET",
    headers: {
      ...(auth && { authorization: "Bearer " + auth }),
      ...(data && { "content-type": "application/json" }),
      ...(k && { "idempotency-key": k }),
    },
    body: data && JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.message || "Request failed");
  return result;
}
const stamp = (d) => new Date(d).toLocaleTimeString("en-GB");
const pill = (state) => el("span", label[state], "badge " + state);
const text = (a, b) => {
  const div = el("div");
  div.append(el("b", a), el("small", b));
  return div;
};
const line = (a, b) => {
  const div = el("div", null, "line");
  div.append(el("span", a), el("b", b));
  return div;
};
function counts() {
  const stats = [
    ["All deliveries", rows.length, "all"],
    [
      "Delivered",
      rows.filter((x) => x.state === "delivered").length,
      "delivered",
    ],
    [
      "In progress",
      rows.filter((x) => !["delivered", "dead"].includes(x.state)).length,
      "retrying",
    ],
    ["Dead letters", rows.filter((x) => x.state === "dead").length, "dead"],
  ];
  $("summary").replaceChildren(
    ...stats.map(([name, n, css]) => {
      const d = el("div", null, css);
      d.append(el("small", name), el("strong", n));
      return d;
    }),
  );
}
function render() {
  counts();
  const matches = rows.filter(
    (x) =>
      (filter === "All" ||
        (filter === "In progress" &&
          ["running", "queued", "retrying"].includes(x.state)) ||
        filter === label[x.state]) &&
      [x.name, x.type, x.event_id, x.id]
        .join(" ")
        .toLowerCase()
        .includes($("search").value.trim().toLowerCase()),
  );
  if (!matches.some((x) => x.id === selected))
    selected = (
      matches.find((x) =>
        points.some((p) => p.id === x.endpoint_id && !p.healthy),
      ) ||
      matches.find((x) => x.state !== "delivered") ||
      matches[0]
    )?.id;
  for (const tab of $("filters").children)
    tab.setAttribute("aria-pressed", String(tab.textContent === filter));
  const list = matches.map((x) => {
    const b = button(
      "",
      async () => {
        selected = x.id;
        render();
        await details();
        if (matchMedia("(max-width:800px)").matches)
          $("detail").scrollIntoView({ block: "start" });
      },
      "item",
    );
    b.setAttribute("aria-pressed", String(x.id === selected));
    const meta = el("div");
    meta.append(
      pill(x.state),
      el("small", (x.status ? x.status + " · " : "") + stamp(x.updated_at)),
    );
    b.append(text(x.type, x.name), meta);
    return b;
  });
  if (!matches.length)
    list.push(
      el(
        "p",
        rows.length
          ? "No matching deliveries."
          : points.length
            ? "Send an event to start delivering."
            : "Register an endpoint to get started.",
        "empty",
      ),
    );
  $("queue").replaceChildren(...list);
}
async function details() {
  const id = selected;
  if (!id) {
    $("detail").replaceChildren(
      el("p", "Choose a delivery to inspect its attempts."),
    );
    return;
  }
  const detail = await api("deliveries/" + id);
  if (id !== selected) return;
  const point = points.find((p) => p.id === detail.endpoint_id);
  const box = el("div");
  const title = el("div", null, "heading");
  title.append(el("h2", detail.name), pill(detail.state));
  box.append(
    title,
    el("code", detail.url),
    line("Event ID", detail.event_id),
    line("Attempts this cycle", detail.count + " / " + point.limit_attempts),
  );
  const recover = () => api("endpoints/" + point.id + "/recover", {});
  const replay = () =>
    api("deliveries/" + id + "/replay", { cycle: detail.cycle });
  if (!point.active)
    box.append(
      button(
        "Resume endpoint",
        async () => {
          await api("endpoints/" + point.id + "/resume", {});
          await refresh();
        },
        "primary",
      ),
    );
  else if (detail.state === "dead") {
    const failed = demo && !point.healthy;
    box.append(
      el(
        "p",
        failed
          ? "The demo receiver is returning 503. Restore it and resend this event with its original ID."
          : "The receiver did not accept this event. Replay after correcting the issue.",
        "explain",
      ),
    );
    box.append(
      button(
        failed ? "Restore & replay" : "Replay delivery",
        async () => {
          if (failed) await recover();
          await replay();
          filter = "All";
          await refresh();
        },
        "primary",
      ),
    );
  } else if (detail.state === "retrying")
    box.append(
      el(
        "p",
        "Next attempt after " +
          stamp(detail.due) +
          (demo && !point.healthy
            ? ". This receiver is offline. You can restore it after the last retry."
            : ""),
        "explain",
      ),
    );
  else if (detail.state === "delivered" && demo)
    box.append(
      el(
        "p",
        "The receiver verified the signature and accepted this event.",
        "success",
      ),
    );
  box.append(el("h3", "Attempt history"));
  if (!detail.attempts.length) box.append(el("p", "Waiting for the worker."));
  for (const a of detail.attempts) {
    const d = el("div", null, "attempt");
    d.append(
      el(
        "b",
        a.status || "Error",
        a.outcome === "accepted" ? "delivered" : "dead",
      ),
      el(
        "span",
        (a.cycle ? "Replay " + a.cycle + " · " : "") + "Attempt " + a.number,
      ),
      el("small", a.elapsed_ms + " ms"),
      el("small", stamp(a.created_at)),
    );
    box.append(d);
  }
  const head = el("div", null, "heading");
  head.append(
    el("h3", "Signed payload"),
    button(
      "Copy raw body",
      async () => {
        await navigator.clipboard.writeText(detail.body);
        head.lastChild.textContent = "Copied";
      },
      "plain",
    ),
  );
  box.append(head, el("pre", JSON.stringify(JSON.parse(detail.body), null, 2)));
  $("detail").replaceChildren(box);
}
async function refresh() {
  if (!token) return;
  const g = ++generation;
  const data = await api("deliveries");
  if (g !== generation) return;
  rows = data.deliveries;
  points = data.endpoints;
  demo = data.demo;
  $("workspace").textContent = demo ? "Sandbox" : "Workspace";
  $("note").textContent = demo
    ? "Private sandbox · Built-in receivers only · Temporary data"
    : "Showing the latest 200 deliveries";
  $("error").hidden = true;
  render();
  await details();
  ready = true;
}
for (const f of ["All", "In progress", "Dead letter", "Delivered"])
  $("filters").append(
    button(f, async () => {
      filter = f;
      render();
      await details();
    }),
  );
$("search").oninput = () => {
  render();
  details().catch(error);
};
function field(name, value, area = false) {
  const l = el("label", name),
    input = el(area ? "textarea" : "input");
  input.value = value;
  input.required = true;
  l.append(input);
  $("fields").append(l);
  return input;
}
function modal(title, submit, fn) {
  $("fields").replaceChildren();
  $("title").textContent = title;
  $("message").textContent = "";
  $("submit").hidden = !submit;
  $("submit").textContent = submit;
  $("form").onsubmit = async (e) => {
    e.preventDefault();
    $("submit").disabled = true;
    try {
      await fn();
    } catch (err) {
      $("message").textContent = err.message;
    } finally {
      $("submit").disabled = false;
    }
  };
  if (!$("modal").open) $("modal").showModal();
}
$("close").onclick = () => $("modal").close();
const example = () => ({
  order_id: "ord_" + crypto.randomUUID().slice(0, 6),
  amount: 1250000,
  currency: "NGN",
});
async function send(type, data, k) {
  const event = await api("events", { type, data }, k);
  filter = "All";
  $("search").value = "";
  selected = "";
  await refresh();
  const found =
    rows.find(
      (r) =>
        r.event_id === event.id &&
        points.some((p) => p.id === r.endpoint_id && !p.healthy),
    ) ||
    rows.find((r) => r.event_id === event.id && r.state !== "delivered") ||
    rows.find((r) => r.event_id === event.id);
  if (found) {
    selected = found.id;
    render();
    await details();
  }
}
$("send").onclick = () => {
  modal("Send event", "Send event", async () => {
    await send(type.value, JSON.parse(data.value), k.value);
    $("modal").close();
  });
  const type = field("Event type", "order.paid"),
    data = field("JSON data", JSON.stringify(example(), null, 2), true),
    k = field("Idempotency key", crypto.randomUUID());
  $("fields").append(
    el(
      "p",
      "Each registered endpoint gets a separate delivery. Paused endpoints retain pending work.",
    ),
  );
};
function reveal(secret) {
  modal("Signing secret", "", null);
  $("fields").append(
    el("p", "Save this key now. It will not be displayed again."),
    el("pre", secret),
    button("Copy secret", () => navigator.clipboard.writeText(secret)),
  );
}
$("destinations").onclick = () => {
  modal("Endpoints", demo ? "Done" : "Register endpoint", async () => {
    if (demo) return $("modal").close();
    const entry = await api("endpoints", {
      name: name.value,
      url: url.value,
      attempts: Number(limit.value),
    });
    await refresh();
    reveal(entry.secret);
  });
  for (const p of points) {
    const d = el("div", null, "endpoint");
    d.append(text(p.name, p.url + " · " + p.limit_attempts + " attempts"));
    const actions = el("div", null, "actions");
    for (const op of [
      p.active ? "pause" : "resume",
      ...(demo ? [p.healthy ? "fail" : "recover"] : []),
      "rotate",
    ]) {
      actions.append(
        button(
          {
            fail: "Take offline",
            recover: "Restore",
            rotate: "Rotate secret",
            pause: "Pause",
            resume: "Resume",
          }[op],
          async () => {
            if (
              op === "rotate" &&
              !confirm(
                "Rotate the signing secret? Both signatures will be sent for five minutes.",
              )
            )
              return;
            const result = await api("endpoints/" + p.id + "/" + op, {});
            await refresh();
            if (result.secret) return reveal(result.secret);
            $("destinations").click();
          },
          "plain",
        ),
      );
    }
    d.append(actions);
    $("fields").append(d);
  }
  if (demo) {
    $("fields").append(
      el(
        "p",
        "These receivers run inside Hooklane. Self-host the service to connect approved HTTPS destinations.",
      ),
    );
    return;
  }
  const name = field("Endpoint name", ""),
    url = field("HTTPS destination", ""),
    limit = field("Maximum attempts", "5");
};
$("access").onclick = () => {
  modal("Workspace API key", "Connect", async () => {
    await api("deliveries", null, null, input.value);
    token = input.value;
    sessionStorage.setItem("hooklane", token);
    selected = "";
    filter = "All";
    await refresh();
    $("modal").close();
  });
  const input = field("Bearer token", token || "");
  input.type = "password";
  if (token)
    $("fields").append(
      button("Copy API key", async () => {
        await navigator.clipboard.writeText(token);
        $("message").textContent = "Copied.";
      }),
    );
  if (demo)
    $("fields").append(
      button("Start fresh sandbox", () => {
        sessionStorage.removeItem("hooklane");
        location.reload();
      }),
    );
};
async function init() {
  const config = await (await fetch("/config.json")).json();
  demo = config.demo;
  if (!token && demo) {
    token = (await api("demo", {})).apiKey;
    sessionStorage.setItem("hooklane", token);
    await send("order.paid", example(), crypto.randomUUID());
  } else if (!token) {
    $("access").click();
    return;
  } else await refresh();
}
init().catch(error);
setInterval(() => {
  if (ready && !document.hidden && !$("modal").open) refresh().catch(error);
}, 3500);
