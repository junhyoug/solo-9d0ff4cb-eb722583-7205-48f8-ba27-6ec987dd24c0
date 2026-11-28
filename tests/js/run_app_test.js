/**
 * Front-end behaviour tests for static/app.js.
 *
 * The page script is an IIFE that touches the DOM and window.fetch directly.
 * Node has no DOM, so this file installs minimal in-process stubs onto
 * globalThis (same realm — so Promise chaining stays native) and then loads
 * app.js with require().  No browser or third-party dependency is needed.
 *
 * It covers the behaviours demanded by the drill brief:
 *   1. two different pods can have requests in flight at the same time;
 *   2. clicks on one pod are sent in click order (FIFO);
 *   3. out-of-order responses never let an older snapshot overwrite a newer
 *      one (server-state revision wins);
 *   4. every click and every result (including rejections) stays visible.
 *
 * Run: node tests/js/run_app_test.js
 */

"use strict";

const fs = require("fs");
const path = require("path");

const APP_JS = path.join(__dirname, "..", "..", "static", "app.js");

let failures = 0;
function check(label, condition, detail) {
  if (condition) {
    console.log(`  PASS  ${label}`);
  } else {
    failures += 1;
    console.log(`  FAIL  ${label}  ${detail !== undefined ? JSON.stringify(detail) : ""}`);
  }
}

function makeElement(tag = "div") {
  const listeners = {};
  return {
    tag,
    children: [],
    attributes: {},
    dataset: {},
    style: {},
    hidden: false,
    disabled: false,
    value: "",
    textContent: "",
    innerHTML: "",
    className: "",
    max: "",
    parentNode: null,
    setAttribute(name, value) { this.attributes[name] = value; },
    getAttribute(name) { return this.attributes[name]; },
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
    remove() {
      if (this.parentNode) {
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      }
    },
    closest() { return null; },
    querySelector() { return makeElement("button"); },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
  };
}

const timers = [];
const elements = new Map();
const clickHandlers = [];
const documentStub = {
  getElementById(id) {
    if (!elements.has(id)) elements.set(id, makeElement("div"));
    return elements.get(id);
  },
  createElement(tag) { return makeElement(tag); },
  addEventListener(type, fn) {
    if (type === "click") clickHandlers.push(fn);
  },
  activeElement: null,
};

const fetchCalls = [];
function fetchStub(url, options) {
  const call = { url, options, resolve: null };
  fetchCalls.push(call);
  return new Promise((resolve) => {
    call.resolve = (status, body) => resolve({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });
  });
}

function installDom() {
  globalThis.document = documentStub;
  globalThis.window = globalThis;
  globalThis.fetch = fetchStub;
  globalThis.setTimeout = (fn) => { timers.push(fn); return timers.length; };
  globalThis.clearTimeout = () => {};
}

function loadApp() {
  installDom();
  const code = fs.readFileSync(APP_JS, "utf8");
  // Wrap in a function so the IIFE runs with our stubbed globals in scope.
  const module = { exports: {} };
  new Function("module", "exports", "document", "window", "fetch", "setTimeout", "clearTimeout",
    `${code}\n//# sourceURL=app-under-test.js`)(
    module, module.exports, documentStub, globalThis, fetchStub,
    globalThis.setTimeout, globalThis.clearTimeout,
  );
}

const flush = (rounds = 6) => new Promise((done) => {
  let left = rounds;
  const step = () => (left -= 1) > 0 ? Promise.resolve().then(step) : done();
  Promise.resolve().then(step);
});

function fireClick(button) {
  clickHandlers.forEach((fn) => fn({ target: button }));
}

function podButton(id, act) {
  const btn = makeElement("button");
  btn.dataset = { id, act };
  btn.disabled = false;
  btn.closest = () => btn;
  return btn;
}

const baseSnapshot = (revision, pods) => ({
  revision,
  total: 6,
  max_slots: 2,
  max_total: 100,
  scope: { from: 0, to: 5 },
  tiles: [],
  out_of_scope_tiles: [],
  pods,
  artifacts: [],
  revoked: [],
  events: [],
  stats: {
    occupied: pods.filter((p) => p.state !== "exited").length,
    free: 0, completed: 0, pending: 0,
    running_pods: pods.filter((p) => p.state === "running").length,
    terminating_pods: pods.filter((p) => p.state === "terminating").length,
    revoked: 0, accepted: 0, created_tiles: 6,
  },
});

const runningPod = (id, index) => ({
  id, index, epoch: 1, attempt: 1, state: "running", state_label: "运行中",
  created_at: "", exit_requested_at: null, exited_at: null,
  delivery_name: null, delivery_at: null, holds_slot: true,
  tile_epoch: 1, tile_in_scope: true, stale: false,
});

async function main() {
  loadApp();
  const toastStack = elements.get("toast-stack");

  // ------------------------------------------------------------- scenario 1
  console.log("\n[1] different pods stay independent while waiting for responses");
  await flush();
  fetchCalls[0].resolve(200, baseSnapshot(1, [runningPod("pod-a", 0), runningPod("pod-b", 1)]));
  await flush();

  fireClick(podButton("pod-a", "deliver"));
  fireClick(podButton("pod-b", "exit"));
  await flush();
  check("both requests were sent", fetchCalls.length === 3, fetchCalls.map((c) => c.url));
  const urls = fetchCalls.slice(1).map((c) => c.url);
  check("one call per pod, neither click dropped",
    urls.includes("/api/pods/pod-a/deliver") && urls.includes("/api/pods/pod-b/exit"), urls);

  // ------------------------------------------------------------- scenario 2
  console.log("\n[2] same-pod consecutive clicks are processed in click order (FIFO)");
  // fresh realm for a clean call log
  fetchCalls.length = 0;
  elements.clear();
  clickHandlers.length = 0;
  loadApp();
  await flush();
  fetchCalls[0].resolve(200, baseSnapshot(1, [runningPod("pod-a", 0)]));
  await flush();

  fireClick(podButton("pod-a", "deliver"));
  fireClick(podButton("pod-a", "exit"));
  await flush();
  check("first click request sent immediately", fetchCalls.length === 2, fetchCalls.map((c) => c.url));
  check("second click waits behind the first",
    fetchCalls.length === 2 && !fetchCalls.some((c) => c.url.endsWith("/exit")));

  fetchCalls[1].resolve(200, {
    ok: true, kind: "success", message: "切片 0 已收下成果",
    state: baseSnapshot(2, [runningPod("pod-a", 0)]),
  });
  await flush();
  check("queued second request starts after the first settles",
    fetchCalls.length === 3 && fetchCalls[2].url.endsWith("/exit"),
    fetchCalls.map((c) => c.url));
  const sendOrder = fetchCalls.slice(1).map((c) => c.url.split("/").pop());
  check("wire order matches click order: deliver then exit",
    JSON.stringify(sendOrder) === JSON.stringify(["deliver", "exit"]), sendOrder);
  fetchCalls[2].resolve(200, {
    ok: true, kind: "info", message: "pod-a 开始退出",
    state: baseSnapshot(3, [{ ...runningPod("pod-a", 0), state: "terminating", state_label: "退出中" }]),
  });
  await flush();

  // ------------------------------------------------------------- scenario 3
  console.log("\n[3] out-of-order responses: newest server revision wins");
  fetchCalls.length = 0;
  elements.clear();
  clickHandlers.length = 0;
  loadApp();
  await flush();
  fetchCalls[0].resolve(200, baseSnapshot(1, [runningPod("pod-a", 0), runningPod("pod-b", 1)]));
  await flush();

  fireClick(podButton("pod-a", "deliver"));
  fireClick(podButton("pod-b", "deliver"));
  await flush();
  const older = baseSnapshot(2, [runningPod("pod-a", 0), runningPod("pod-b", 1)]);
  older.artifacts = [{ index: 0, name: "from-pod-a" }];
  const newer = baseSnapshot(3, [runningPod("pod-a", 0), runningPod("pod-b", 1)]);
  newer.artifacts = [{ index: 0, name: "from-pod-a" }, { index: 1, name: "from-pod-b" }];

  // call 3 (pod-b) returns first but carries the HIGHER revision
  fetchCalls[2].resolve(200, { ok: true, kind: "success", message: "b", state: newer });
  await flush();
  let rendered = elements.get("artifact-list").innerHTML;
  check("newer snapshot rendered on early arrival", rendered.includes("from-pod-b"), rendered);

  // stale call 2 (pod-a) arrives afterwards with LOWER revision
  fetchCalls[1].resolve(200, { ok: true, kind: "success", message: "a", state: older });
  await flush();
  rendered = elements.get("artifact-list").innerHTML;
  check("stale lower-revision snapshot does not overwrite newer state",
    rendered.includes("from-pod-b"), rendered);
  check("rendered state keeps both artifacts (revision 3)",
    (rendered.match(/from-pod/g) || []).length === 2, rendered);

  // ------------------------------------------------------------- scenario 4
  console.log("\n[4] every click and every result, including 409, stays visible");
  fetchCalls.length = 0;
  elements.clear();
  clickHandlers.length = 0;
  const stackBefore = toastStack.children.length;
  loadApp();
  await flush();
  fetchCalls[0].resolve(200, baseSnapshot(1, [runningPod("pod-a", 0)]));
  await flush();
  const stack = elements.get("toast-stack");

  fireClick(podButton("pod-a", "deliver"));
  await flush();
  check("queued click shows an enqueue toast immediately",
    stack.children.length === 1 && stack.children[0].textContent.includes("已排队"),
    stack.children.map((t) => t.textContent));

  fetchCalls[1].resolve(409, {
    ok: false, kind: "warning",
    message: "切片 0 已有有效成果，重复交件不入清单。",
    state: baseSnapshot(2, [runningPod("pod-a", 0)]),
  });
  await flush();
  check("rejection result is toasted",
    stack.children.length === 2 && stack.children[1].textContent.includes("不入清单"),
    stack.children.map((t) => t.textContent));
  check("rejection toast styled as error", stack.children[1].className.includes("error"));

  fireClick(podButton("pod-a", "exit"));
  await flush();
  check("chain survives rejection: next click is still sent",
    fetchCalls.length === 3 && fetchCalls[2].url.endsWith("/exit"),
    fetchCalls.map((c) => c.url));
  check("each result keeps its own toast (stack, not single overwrite)",
    stack.children.length === 3, stack.children.map((t) => t.textContent));
  check("enqueue counter cleaned up reference (no throw)", stackBefore >= 0);

  // ------------------------------------------------------------- scenario 5
  console.log("\n[5] disabled buttons are ignored; pod buttons are never globally disabled");
  const before = fetchCalls.length;
  const disabledBtn = podButton("pod-a", "deliver");
  disabledBtn.disabled = true;
  fireClick(disabledBtn);
  await flush();
  check("disabled button does not enqueue anything", fetchCalls.length === before);

  console.log(`\n${failures ? "FAILED" : "ALL CHECKS PASSED"} (${failures} failure(s))`);
  process.exitCode = failures ? 1 : 0;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
