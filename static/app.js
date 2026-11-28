(() => {
  "use strict";

  const els = {
    totalInput: document.getElementById("total-input"),
    totalForm: document.getElementById("total-form"),
    resetBtn: document.getElementById("reset-btn"),
    toastStack: document.getElementById("toast-stack"),
    stats: document.getElementById("stats"),
    tileGrid: document.getElementById("tile-grid"),
    outScope: document.getElementById("out-scope"),
    outScopeGrid: document.getElementById("out-scope-grid"),
    scopeNote: document.getElementById("scope-note"),
    podList: document.getElementById("pod-list"),
    artifactList: document.getElementById("artifact-list"),
    artifactCount: document.getElementById("artifact-count"),
    revokedList: document.getElementById("revoked-list"),
    eventList: document.getElementById("event-list"),
    slotText: document.getElementById("slot-text"),
    slotDots: document.getElementById("slot-dots"),
  };

  let state = null;
  let toastTimers = [];

  // One FIFO chain per pod: clicks on the same pod are sent and settled in
  // click order, while different pods never block each other.  Global
  // commands (total change / reset) have their own chain and only disable the
  // global controls while in flight — pod buttons stay clickable.
  const podChains = new Map();
  let globalChain = Promise.resolve();
  // Per-pod count of queued/in-flight commands for the "pending" badge.
  const pending = new Map();
  let globalPending = 0;

  const esc = (value) =>
    String(value ?? "").replace(/[&<>"']/g, (ch) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    })[ch]);

  const shortTime = (iso) => {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleTimeString("zh-CN", { hour12: false });
  };

  const ACTION_LABELS = {
    deliver: "交件",
    exit: "请求退出",
    "finish-exit": "完成退出",
  };

  function showToast(message, kind) {
    if (!message) return;
    const node = document.createElement("div");
    node.className = `toast ${kind || "info"}`;
    node.setAttribute("role", "status");
    node.textContent = message;
    els.toastStack.appendChild(node);
    const timer = setTimeout(() => {
      node.remove();
      toastTimers = toastTimers.filter((item) => item.timer !== timer);
    }, 6000);
    toastTimers.push({ timer, node });
  }

  // Snapshots carry a server-side monotonic revision.  A response that arrives
  // late with an older revision must never overwrite a newer state already
  // rendered: the newest server state received always wins.
  function applyState(next) {
    if (!next || typeof next.revision !== "number") return;
    if (state && next.revision < state.revision) return;
    state = next;
    render();
  }

  async function api(path, options = {}) {
    const res = await fetch(path, {
      method: options.method || "GET",
      headers: { "Content-Type": "application/json" },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch { /* ignore */ }
    if (data && data.state) applyState(data.state);
    if (!res.ok) {
      const msg = (data && data.message) || `请求失败（HTTP ${res.status}）`;
      throw new Error(msg);
    }
    return data;
  }

  async function refresh() {
    try {
      applyState(await api("/api/state"));
    } catch (err) {
      showToast(err.message, "error");
    }
  }

  // Enqueue a command at the tail of one chain.  The chain serialises
  // execution, so for a given pod requests leave and complete in click order;
  // errors are swallowed inside the task so a rejection never breaks the
  // chain and every command's own result is toasted.
  function enqueue(registry, key, task) {
    const previous = registry.get(key) || Promise.resolve();
    const next = previous.then(() => task()).catch(() => {});
    registry.set(key, next);
    next.finally(() => {
      if (registry.get(key) === next) registry.delete(key);
    });
    return next;
  }

  function runPodAction(podId, act) {
    pending.set(podId, (pending.get(podId) || 0) + 1);
    render();
    const path = `/api/pods/${encodeURIComponent(podId)}/${act}`;
    const label = ACTION_LABELS[act] || act;
    showToast(`已排队：${podId} 的「${label}」将按点击顺序处理。`, "info");
    enqueue(podChains, podId, async () => {
      try {
        const data = await api(path, { method: "POST", body: {} });
        showToast((data && data.message) || "操作完成。", (data && data.kind) || "success");
      } catch (err) {
        showToast(`${podId}「${label}」失败：${err.message}`, "error");
      } finally {
        pending.set(podId, Math.max(0, (pending.get(podId) || 1) - 1));
        render();
      }
    });
  }

  function runGlobal(action, successFallback) {
    if (globalPending > 0) return;
    globalPending += 1;
    setGlobalControlsEnabled(false);
    showToast("已排队：全局操作将在当前全局操作结束后执行。", "info");
    globalChain = globalChain.then(async () => {
      try {
        const data = await action();
        showToast((data && data.message) || successFallback, (data && data.kind) || "success");
        if (state) els.totalInput.value = String(state.total);
      } catch (err) {
        showToast(err.message, "error");
      } finally {
        globalPending = 0;
        setGlobalControlsEnabled(true);
        render();
      }
    });
  }

  function setGlobalControlsEnabled(enabled) {
    if (els.totalInput) els.totalInput.disabled = !enabled;
    els.totalForm.querySelector("button").disabled = !enabled;
    els.resetBtn.disabled = !enabled;
  }

  function tileCard(tile, compact = false) {
    const artifact = tile.artifact
      ? `<div class="meta" title="${esc(tile.artifact.name)}">成果 ${esc(tile.artifact.name)}</div>`
      : "";
    const pod = tile.pod_id
      ? `<div class="meta">${esc(tile.pod_id)} · ${esc(tile.pod_state_label)}</div>`
      : "";
    return `
      <div class="tile ${compact ? "compact" : ""} state-${esc(tile.state)}">
        <div class="idx">#${tile.index}</div>
        <div class="meta">第 ${tile.epoch} 轮 · 尝试 ${tile.attempts}</div>
        <span class="badge ${esc(tile.state)}">${esc(tile.state_label)}</span>
        ${pod}${artifact}
      </div>`;
  }

  function renderStats(s) {
    const items = [
      ["名额占用", `${s.stats.occupied} / ${s.max_slots}`, s.stats.occupied >= s.max_slots ? "warn" : ""],
      ["空余名额", s.stats.free, s.stats.free > 0 ? "ok" : ""],
      ["成果清单", s.stats.accepted, "ok"],
      ["已完成切片", `${s.stats.completed} / ${s.total}`, ""],
      ["待派发", s.stats.pending, ""],
      ["运行中 Pod", s.stats.running_pods, ""],
      ["退出中 Pod", s.stats.terminating_pods, s.stats.terminating_pods ? "warn" : ""],
      ["撤下成果", s.stats.revoked, s.stats.revoked ? "warn" : ""],
    ];
    els.stats.innerHTML = items.map(([k, v, cls]) => `
      <div class="stat"><div class="k">${esc(k)}</div><div class="v ${cls}">${esc(v)}</div></div>
    `).join("");
  }

  function renderSlots(s) {
    els.slotText.textContent = `${s.stats.occupied} / ${s.max_slots}`;
    const dots = [];
    const terminating = s.pods.filter((p) => p.state === "terminating").length;
    for (let i = 0; i < s.max_slots; i += 1) {
      let cls = "";
      if (i < s.stats.occupied) cls = i < s.stats.occupied - terminating ? "on" : "term";
      dots.push(`<span class="dot ${cls}"></span>`);
    }
    els.slotDots.innerHTML = dots.join("");
  }

  function renderTiles(s) {
    els.scopeNote.textContent = s.scope
      ? `当前范围 #0 – #${s.scope.to}（${s.total} 片）`
      : "当前范围为空（0 片）";
    els.tileGrid.innerHTML = s.tiles.length
      ? s.tiles.map((t) => tileCard(t)).join("")
      : `<div class="empty">当前没有切片。把总数调大即可纳入。</div>`;

    if (s.out_of_scope_tiles.length) {
      els.outScope.hidden = false;
      els.outScopeGrid.innerHTML = s.out_of_scope_tiles.map((t) => tileCard(t, true)).join("");
    } else {
      els.outScope.hidden = true;
      els.outScopeGrid.innerHTML = "";
    }
  }

  // Buttons stay enabled while a request is in flight: only a visual
  // "pending" state is added so rapid clicks are queued instead of dropped.
  function podActions(pod) {
    if (pod.state === "exited") {
      return `<span class="badge exited">已退出 · 已释放名额</span>`;
    }
    const busy = (pending.get(pod.id) || 0) > 0;
    const pendingCls = busy ? " pending-busy" : "";
    const deliver = pod.state === "running"
      ? `<button class="btn small primary${pendingCls}" data-act="deliver" data-id="${esc(pod.id)}">交件</button>`
      : `<button class="btn small" disabled title="退出中的 Pod 交件不入清单">交件</button>`;
    const exit = pod.state === "running"
      ? `<button class="btn small${pendingCls}" data-act="exit" data-id="${esc(pod.id)}">请求退出</button>`
      : `<button class="btn small${pendingCls}" data-act="finish-exit" data-id="${esc(pod.id)}">完成退出</button>`;
    return `${deliver}${exit}`;
  }

  function renderPods(s) {
    if (!s.pods.length) {
      els.podList.innerHTML = `<div class="empty">还没有 Pod。调整切片总数会自动派发。</div>`;
      return;
    }
    els.podList.innerHTML = s.pods.map((pod) => {
      const flags = [];
      if (pod.holds_slot) flags.push(pod.state === "terminating" ? "占名额（退出中）" : "占名额");
      else flags.push("不占名额");
      if (pod.stale) flags.push("旧轮次 Pod");
      if (!pod.tile_in_scope) flags.push("越界切片");
      const queued = pending.get(pod.id) || 0;
      if (queued > 0) flags.push(`处理中 ${queued}`);
      const delivery = pod.delivery_name
        ? ` · 已交件 <span class="name">${esc(pod.delivery_name)}</span>`
        : "";
      return `
        <div class="pod ${pod.stale ? "stale" : ""}">
          <div class="row1">
            <span class="id">${esc(pod.id)}</span>
            <span class="badge ${esc(pod.state)}">${esc(pod.state_label)}</span>
            ${flags.map((f) => `<span class="badge pending">${esc(f)}</span>`).join("")}
          </div>
          <div class="row2">
            切片 #${pod.index} · 第 ${pod.epoch} 轮 · 尝试 ${pod.attempt}${delivery}
            ${pod.exit_requested_at ? ` · 退出请求 ${shortTime(pod.exit_requested_at)}` : ""}
            ${pod.exited_at ? ` · 已退出 ${shortTime(pod.exited_at)}` : ""}
          </div>
          <div class="actions">${podActions(pod)}</div>
        </div>`;
    }).join("");
  }

  function renderArtifacts(s) {
    els.artifactCount.textContent = `共 ${s.artifacts.length} 份`;
    els.artifactList.innerHTML = s.artifacts.length
      ? s.artifacts.map((a) => `
          <li>
            <span class="name">${esc(a.name)}</span>
            <span class="meta">切片 #${a.index} · 第 ${a.epoch} 轮 · ${esc(a.pod_id)} · ${shortTime(a.delivered_at)}</span>
          </li>`).join("")
      : `<li class="empty">暂无成果。让运行中的 Pod 交件。</li>`;

    els.revokedList.innerHTML = s.revoked.length
      ? s.revoked.map((r) => `
          <li>
            <span class="name">${esc(r.name)}</span>
            <span class="meta">切片 #${r.index} · ${esc(r.reason)} · ${shortTime(r.revoked_at)}</span>
          </li>`).join("")
      : `<li class="empty">暂无撤下记录。</li>`;
  }

  function renderEvents(s) {
    els.eventList.innerHTML = s.events.length
      ? s.events.map((e) => `
          <li class="${esc(e.level)}">
            <span class="t">${shortTime(e.at)}</span>
            <span class="m">${esc(e.message)}</span>
          </li>`).join("")
      : `<li class="empty">暂无事件。</li>`;
  }

  function render() {
    if (!state) return;
    renderSlots(state);
    renderStats(state);
    renderTiles(state);
    renderPods(state);
    renderArtifacts(state);
    renderEvents(state);
    if (document.activeElement !== els.totalInput) {
      els.totalInput.value = String(state.total);
    }
    els.totalInput.max = String(state.max_total);
  }

  els.totalForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const raw = els.totalInput.value.trim();
    if (raw === "") { showToast("请填写切片总数。", "error"); return; }
    const total = Number(raw);
    if (!Number.isInteger(total) || total < 0 || total > state.max_total) {
      showToast(`切片总数必须是 0 到 ${state.max_total} 之间的整数。`, "error");
      return;
    }
    runGlobal(() => api("/api/total", { method: "POST", body: { total } }), "范围已调整。");
  });

  els.resetBtn.addEventListener("click", () => {
    const raw = els.totalInput.value.trim();
    const parsed = Number(raw);
    const total = raw !== "" && Number.isInteger(parsed) && parsed >= 0 && parsed <= state.max_total
      ? parsed
      : state.total;
    runGlobal(() => api("/api/reset", { method: "POST", body: { total } }), "演练已重置。");
  });

  document.addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-act]");
    if (!btn || btn.disabled) return;
    runPodAction(btn.dataset.id, btn.dataset.act);
  });

  refresh();
})();
