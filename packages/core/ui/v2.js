// «Explorar»: el flujo con `engine: v2`. Demo, vistas, flujos y comparación de una rama, sin IA salvo que se pida.
// ChipV2(panel, deps) → { mount(proyecto) }. Con el motor legacy no se monta y la pestaña sigue oculta.
(function () {
  "use strict";
  const STATUS = {
    "in-code": ["Solo en el código", ""], discovered: ["Sin comprobar", ""], verified: ["Verificada", "ok"], blocked: ["Bloqueada", "wa"],
    unreachable: ["No alcanzada", "er"], unsupported: ["No compatible", "er"],
  };
  const KIND = { page: "Página", modal: "Modal", drawer: "Panel lateral", tab: "Pestaña", error: "Error", empty: "Sin datos" };
  const ORIGIN = { static: "En el código", runtime: "Explorando", manual: "A mano" };
  const OUTCOME = { "not-observed": "Sin comprobar", failed: "Falla", blocked: "Bloqueada" };
  const SUMMARY = [
    ["identical", "Iguales", "ok"], ["visualOnly", "Solo visual", "in"], ["structural", "Estructura", "wa"], ["behavioral", "Comportamiento", "wa"], ["added", "Nuevas", "in"],
    ["removed", "Retiradas", ""], ["notObserved", "Sin observar", ""], ["blocked", "Bloqueadas", "wa"], ["incomparable", "Sin comparar", "er"],
  ];
  const SEVERITY = { blocker: ["Bloquea", "er"], degraded: ["Incompleto", "wa"], info: ["Aviso", ""] };
  const SOLVED = { "resolved-ai": "Resuelta con IA", "resolved-manual": "Resuelta a mano", "resolved-static": "Resuelta", dismissed: "Descartada", unsupported: "No compatible" };
  const TABS = [["demo", "Demo"], ["vistas", "Vistas"], ["flujos", "Flujos"], ["comparacion", "Comparación"]];
  const SAVED = "chipchop-v2-plan";

  window.ChipV2 = function (panel, { api, watch, dialog, notify, escape: esc, badge }) {
    let plan, data, demo, tab = "demo", busy = false, poll, drawn = 0, mounted = false;
    /** What the person allowed in this window, by plan. Never stored. */
    const granted = {};
    const $ = (name) => panel.querySelector(`[data-v="${name}"]`);
    const label = (table, key) => { const [text, kind] = table[key] || [key, ""]; return badge(text, kind); };
    const time = (iso) => new Date(iso).toLocaleString();

    // ---------- tasks and permissions ----------
    function setBusy(value) {
      busy = value;
      panel.querySelectorAll("[data-task]").forEach((b) => { b.disabled = value; });
    }
    function showFailure(failure) {
      $("message").innerHTML = failure ? `<div class="banner er" role="alert"><div class="grow"><b>${esc(failure.message)}</b>${failure.hint ? `<div class="v2-pre">${esc(failure.hint)}</div>` : ""}` +
        `${failure.logTail?.length ? `<details><summary>Últimas líneas del registro</summary><pre class="log">${esc(failure.logTail.join("\n"))}</pre></details>` : ""}</div></div>` : "";
    }
    async function askPermission(code, request) {
      const commands = request.commands.map((command) => `$ ${command}`).join("\n");
      const where = `${request.ref} (${request.commit.slice(0, 7)})`;
      const unisolated = code === "isolation-unavailable";
      const yes = await dialog(unisolated ? {
        kind: "er", title: "Este sistema no puede aislar la ejecución", detail: commands,
        message: `Los comandos de ${where} se ejecutarían con tu usuario: podrían usar la red y escribir en tu carpeta. Hazlo solo si confías en ese código.`,
        buttons: [{ label: "Volver", value: false, primary: true }, { label: "Ejecutar sin aislar", value: true }],
      } : {
        title: "Autorizar ejecución", detail: commands,
        message: `Para continuar con ${where} hay que ejecutar estos comandos del proyecto en una copia aparte. Autoriza solo si confías en ese código.`,
        buttons: [{ label: "Volver", value: false }, { label: "Autorizar y continuar", value: true, primary: true }],
      });
      if (yes) granted[request.plan] = { ...granted[request.plan], [unisolated ? "unisolated" : "execute"]: request.recipeHash };
      return yes;
    }
    async function follow(id, title, task) {
      const run = window.ChipRun.start({ host: $("run"), title, plain: true, autoOpen: false, ...(task ? { startedAt: task.startedAt } : {}) });
      const done = await watch(id, run.push, run, task?.cancelling);
      run.finish(done.status, done.result, done.finishedAt);
      return done;
    }
    /** Runs a task. If it lacks a permission, it asks and repeats. undefined = cancelled, refused or failed, and already explained. */
    async function run(title, path, body) {
      if (busy) return undefined;
      setBusy(true);
      showFailure();
      try {
        for (;;) {
          const done = await follow((await api(`/api/v2/${path}`, "POST", typeof body === "function" ? body() : body)).job, title);
          if (done.status === "cancelled") return undefined;
          const result = done.result;
          if (result?.ok) return result;
          if (!result) {
            showFailure({ message: "No se pudo completar.", hint: "Abre «Ver detalle» para ver qué falló." });
            return undefined;
          }
          const requests = result.failure.permissions || [];
          if (!requests.length) {
            showFailure(result.failure);
            return undefined;
          }
          $("run").hidden = true;
          const kind = result.failure.code === "isolation-unavailable" ? "unisolated" : "execute";
          for (const request of requests) {
            // Already given for these commands and refused again: asking would never end.
            if (granted[request.plan]?.[kind] === request.recipeHash) {
              showFailure(result.failure);
              return undefined;
            }
            if (!(await askPermission(result.failure.code, request))) return undefined;
          }
        }
      } catch (error) {
        notify(error);
        return undefined;
      } finally {
        setBusy(false);
      }
    }
    const act = (work) => async () => { try { await work(); } catch (error) { notify(error); } };

    // ---------- revision ----------
    async function analyze(ref, scenario) {
      if (!ref) return notify("Elige una rama o etiqueta.");
      const result = await run(`Analizar ${ref}`, "analyze", { ref, ...(scenario ? { scenario } : {}) });
      if (!result) return undefined;
      await open(result.plan);
    }
    async function open(next) {
      plan = next;
      sessionStorage.setItem(SAVED, plan.plan);
      $("ref").value = plan.ref;
      await refresh();
    }
    async function refresh() {
      const current = plan;
      const next = await api(`/api/v2/catalogue?plan=${encodeURIComponent(current.plan)}`);
      if (plan !== current) return;
      data = next;
      draw();
    }
    function draw() {
      $("scenario").innerHTML = plan.scenarios.map((s) => `<option value="${esc(s.id)}"${s.id === plan.scenario.id ? " selected" : ""}>${esc(s.title)}</option>`).join("");
      $("scenario").disabled = busy;
      const { routes, actions, calls, handlers } = plan.counts;
      const notes = [...plan.diagnostics, ...(data.snapshot?.diagnostics || [])];
      $("revision").innerHTML = `<div class="card"><div class="row"><div class="grow"><h2>${esc(plan.ref)} <code>${esc(plan.commit.slice(0, 7))}</code></h2>` +
        `<div class="mut">${esc(plan.framework)} · ${routes} rutas · ${actions} acciones · ${calls} llamadas · ${handlers} respuestas simuladas</div></div></div>` +
        (notes.length ? `<details class="v2-notes"><summary>Avisos (${notes.length})</summary><ul>${notes.map((d) => `<li>${esc(d.message)}${d.file ? ` <code>${esc(d.file)}</code>` : ""}</li>`).join("")}</ul></details>` : "") + "</div>";
      $("work").hidden = false;
      drawTab();
      drawUnknowns(data.unknowns);
    }
    function drawTab() {
      panel.querySelectorAll("[data-sub]").forEach((b) => {
        if (b.dataset.sub === tab) b.setAttribute("aria-current", "true");
        else b.removeAttribute("aria-current");
      });
      ({ demo: drawDemo, vistas: drawViews, flujos: drawFlows, comparacion: drawComparison })[tab]();
      setBusy(busy);
    }

    // ---------- demo ----------
    function drawDemo() {
      const mine = demo && demo.plan === plan.plan;
      if (!mine) {
        $("view").innerHTML = `<div class="card"><h2>La aplicación real, con datos de ejemplo</h2><p class="mut">Se abre en una ventana aparte. Las peticiones al backend reciben respuestas simuladas; las que no están previstas se bloquean y aparecen aquí.</p>` +
          `${demo ? `<p>Hay una demo abierta de <b>${esc(demo.ref)}</b>. Al abrir esta se cerrará.</p>` : ""}<button class="btn p" data-task data-v="open">Abrir demo</button></div>`;
        $("open").onclick = act(async () => {
          const result = await run(`Abrir la demo de ${plan.ref}`, "demo", () => ({ plan: plan.plan, permissions: granted[plan.plan] }));
          if (result) setDemo(result.demo);
        });
        return;
      }
      const { isolated, title, detail } = demo.isolationText;
      $("view").innerHTML = `<div class="card"><div class="row"><div class="grow"><h2>Demo abierta ${badge(demo.scenario)}</h2><div class="mut small">${esc(demo.baseUrl || "")}</div></div>` +
        `<button class="btn" data-task data-v="reset">Volver a los datos iniciales</button><button class="btn" data-task data-v="close">Cerrar demo</button></div>` +
        `<div class="banner ${isolated ? "" : "wa"} v2-gap"><b>${esc(title)}</b><span class="grow">${esc(detail)}</span></div>` +
        `<div class="kv v2-gap"><span>Peticiones con respuesta simulada</span><b data-v="mocked"></b></div><div class="kv"><span>Peticiones bloqueadas</span><b data-v="blocked"></b></div></div>`;
      $("reset").onclick = act(async () => setDemo((await api("/api/v2/demo/reset", "POST")).demo));
      $("close").onclick = act(async () => { await api("/api/v2/demo/close", "POST"); setDemo(null); });
      drawDemoCounts();
    }
    function drawDemoCounts() {
      if (!$("mocked")) return;
      $("mocked").textContent = demo.requests.mocked;
      $("blocked").textContent = demo.requests.blocked;
    }
    function setDemo(next) {
      drawn++;
      const changed = !!demo !== !!next || demo?.plan !== next?.plan;
      demo = next || undefined;
      clearTimeout(poll);
      if (demo) poll = setTimeout(watchDemo, 1500);
      if (!plan) return;
      if (changed && tab === "demo") drawTab();
      else if (demo && tab === "demo") drawDemoCounts();
      if (demo?.plan === plan.plan) {
        const known = new Map(data.unknowns.map((u) => [u.id, u]));
        demo.missing.forEach((u) => known.set(u.id, u));
        const next = [...known.values()];
        if (next.length !== data.unknowns.length || next.some((u, i) => u.status !== data.unknowns[i].status)) drawUnknowns(next);
      }
    }
    /** The person can close the window of the demo, or use something that has no simulated answer. */
    async function watchDemo() {
      if (document.hidden) { poll = setTimeout(watchDemo, 1500); return; }
      const before = drawn;
      let wait = 1500;
      try {
        const { demo: next } = await api("/api/v2/demo");
        if (before === drawn) return setDemo(next);
        // Something newer was drawn meanwhile, such as a saved answer or a reset: this response is already old.
      } catch { wait = 5000; }
      clearTimeout(poll);
      poll = demo && setTimeout(watchDemo, wait);
    }

    // ---------- views and flows ----------
    function captureCard() {
      const { snapshot } = data;
      const incomplete = snapshot && snapshot.status !== "complete";
      return `<div class="card"><div class="row"><div class="grow">${snapshot ? `<h2>Capturas ${{ complete: badge("Completas", "ok"), partial: badge("Parciales", "wa"), cancelled: badge("Canceladas", "wa"), failed: badge("Fallidas", "er") }[snapshot.status]}</h2>` +
        `<div class="mut">${esc(data.coverageText)}</div><div class="mut small">${esc(time(snapshot.finishedAt))}</div>` : '<h2>Sin capturas</h2><div class="mut">Esto es lo que dice el código. Al explorar se abre la aplicación y se comprueba cada vista.</div>'}</div>` +
        `<button class="btn${snapshot ? "" : " p"}" data-task data-v="capture">${snapshot ? "Explorar de nuevo" : "Explorar y capturar"}</button></div>` +
        (incomplete ? '<p class="v2-gap">Lo que falta está marcado abajo. Responde a lo que aparece en «Falta por resolver» y explora de nuevo.</p>' : "") + "</div>";
    }
    function bindCapture() {
      $("capture").onclick = act(async () => {
        const again = !!data.snapshot;
        const result = await run(`Explorar ${plan.ref}`, "capture", () => ({ plan: plan.plan, permissions: granted[plan.plan], reuse: !again }));
        if (!result) return;
        await refresh();
        if (result.keptPrevious) showFailure({ message: "La exploración nueva no se completó.", hint: "Se conservan las capturas completas anteriores, que son las que ves." });
      });
    }
    function drawViews() {
      $("view").innerHTML = captureCard() + (data.states.length ? `<div class="v2-grid">${data.states.map((s) => {
        const shot = s.captures.find((c) => c.image);
        const url = shot && `/v2/snapshots/${encodeURI(shot.image)}`;
        return `<article class="card v2-view">${url ? `<a href="${esc(url)}" target="_blank" rel="noopener"><img loading="lazy" src="${esc(url)}" alt="Captura de ${esc(s.name)} (${esc(shot.viewport)})"></a>` : '<div class="v2-empty mut small">Sin captura</div>'}` +
          `<div><b>${esc(s.name)}</b> ${label(STATUS, s.status)}</div><div class="mut small">${esc(KIND[s.kind] || s.kind)}${s.title ? ` · ${esc(s.title)}` : ""}${s.parent ? ` · desde ${esc(s.parent)}` : ""}</div>` +
          `${s.source ? `<code class="small">${esc(s.source)}</code>` : ""}${s.blockedBy.length ? `<div class="small">Bloqueada por: ${s.blockedBy.map((id) => esc(data.unknowns.find((u) => u.id === id)?.summary || id)).join("; ")}</div>` : ""}</article>`;
      }).join("")}</div>` : '<div class="card mut">No se ha encontrado ninguna vista en el código.</div>');
      bindCapture();
    }
    function drawFlows() {
      const seen = (f) => f.origin !== "static" && f.reproducible === "untested" && !OUTCOME[f.outcome];
      const result = (f) => (f.reproducible === "yes" ? badge("Comprobado", "ok") : seen(f) ? badge("Visto una vez", "in") : badge(OUTCOME[f.outcome] || (f.reproducible === "no" ? "No se repite" : "Sin comprobar"), f.outcome === "failed" ? "er" : f.reproducible === "no" || f.outcome === "blocked" ? "wa" : ""));
      $("view").innerHTML = captureCard() + (data.flows.length ? `<div class="card v2-scroll"><table><thead><tr><th>Desde</th><th>Acción</th><th>Hasta</th><th>Origen</th><th>Resultado</th></tr></thead><tbody>${data.flows.map((f) =>
        `<tr><td>${esc(f.from)}</td><td>${esc(f.action)}</td><td>${f.to ? esc(f.to) : "—"}</td><td>${esc(ORIGIN[f.origin] || f.origin)}</td><td>${result(f)}${f.detail ? `<div class="small mut">${esc(f.detail)}</div>` : ""}</td></tr>`).join("")}</tbody></table></div>`
        : '<div class="card mut">Todavía no se conoce ningún flujo.</div>');
      bindCapture();
    }

    // ---------- comparison ----------
    let comparison, comparedWith = "", expected = "restyle";
    function chips(summary) { return `<div class="chips v2-gap">${SUMMARY.map(([key, name, kind]) => `<div class="chip"><b>${summary[key]}</b>${badge(name, kind)}</div>`).join("")}</div>`; }
    const reportLink = (dir, name) => `<a class="btn v2-link" href="/v2/comparisons/${encodeURIComponent(dir)}/report.html" target="_blank" rel="noopener">${name}</a>`;
    function drawComparison() {
      $("view").innerHTML = `<form class="card" data-v="compare"><h2>Comparar con otra rama</h2><p class="mut">Se comparan las capturas de las dos. Las que falten se hacen ahora.</p><div class="row v2-end">` +
        `<label class="f">Antes<input type="text" name="base" list="v2-refs" required autocomplete="off" value="${esc(comparedWith)}"></label><label class="f">Después<input type="text" value="${esc(plan.ref)}" readonly></label>` +
        `<label class="f">Qué se espera<select name="mode"><option value="restyle">Solo cambios visuales</option><option value="flow-audit">Vistas y flujos nuevos</option></select></label><button class="btn p" data-task>Comparar</button></div></form>` +
        `<div data-v="result"></div><div data-v="past"></div>`;
      $("compare").elements.mode.value = expected;
      if (comparison?.head === plan.plan) drawResult();
      $("compare").onsubmit = (event) => {
        event.preventDefault();
        const { base, mode } = event.target.elements;
        act(() => compare(base.value.trim(), mode.value))();
      };
      act(drawPast)();
    }
    async function compare(ref, mode) {
      const head = plan;
      comparedWith = ref;
      expected = mode;
      const before = await run(`Analizar ${ref}`, "analyze", { ref, scenario: head.scenario.id });
      if (!before) return;
      const base = before.plan;
      if (base.commit === head.commit) return showFailure({ message: "Las dos ramas apuntan al mismo commit.", hint: "No hay nada que comparar." });
      const result = await run(`Comparar ${ref} con ${head.ref}`, "compare", () => ({ base: base.plan, head: head.plan, mode, permissions: { [base.plan]: granted[base.plan], [head.plan]: granted[head.plan] } }));
      if (!result) return;
      comparison = { ...result, head: head.plan, title: `${ref} → ${head.ref}` };
      if (plan === head) await refresh();
    }
    function drawResult() {
      const { summary, reasons, title, dir } = comparison;
      $("result").innerHTML = `<div class="card"><div class="row"><h2 class="grow">${esc(title)}</h2>${reportLink(dir, "Abrir informe")}</div>${chips(summary)}` +
        `<div class="banner ${reasons.length ? "wa" : ""} v2-gap" role="status"><b>${reasons.length ? "Hay algo que revisar" : "Sin cambios que revisar"}</b><span class="grow">${reasons.length ? reasons.map(esc).join(" · ") : "Todo entra en lo que se esperaba."}</span></div></div>`;
    }
    async function drawPast() {
      const list = await api("/api/v2/comparisons");
      if (!$("past") || !list.length) return;
      $("past").innerHTML = `<div class="card"><h2>Comparaciones guardadas</h2>${list.map((c) => `<div class="kv v2-past"><span><code>${esc(c.base.slice(0, 7))} → ${esc(c.head.slice(0, 7))}</code> <span class="mut small">${esc(time(c.generatedAt))}</span></span>` +
        `${c.html ? `<a href="/v2/comparisons/${encodeURIComponent(c.dir)}/report.html" target="_blank" rel="noopener">Abrir informe</a>` : ""}</div>`).join("")}</div>`;
    }

    // ---------- what is missing ----------
    function drawUnknowns(unknowns) {
      drawn++;
      const order = Object.keys(SEVERITY);
      const list = [...unknowns].sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
      data.unknowns = list;
      const open = list.filter((u) => u.status === "open").length;
      $("unknowns").innerHTML = list.length ? `<div class="card"><h2>Falta por resolver ${badge(open, open ? "wa" : "ok")}</h2><p class="mut">Nada de esto usa IA si no lo pides.</p>${list.map((u) => `<div class="v2-unknown" data-id="${esc(u.id)}"><div class="grow">` +
        `${u.status === "open" ? label(SEVERITY, u.severity) : badge(SOLVED[u.status] || u.status, "ok")} <b>${esc(u.summary)}</b>${u.places.length ? `<div class="small"><code>${u.places.map(esc).join("</code> <code>")}</code></div>` : ""}` +
        `${u.answerable ? "" : '<div class="small mut">Se resuelve cambiando el proyecto o su configuración.</div>'}</div>` +
        `${u.answerable ? `<button class="ws-text" data-answer>${u.status === "open" ? "Responder a mano" : "Cambiar respuesta"}</button>` : ""}${u.canAskAi && u.status === "open" ? '<button class="ws-text" data-ai>Preguntar a la IA…</button>' : ""}</div>`).join("")}</div>` : "";
      $("unknowns").querySelectorAll("[data-id]").forEach((row) => {
        const unknown = list.find((u) => u.id === row.dataset.id);
        const [manual, ai] = [row.querySelector("[data-answer]"), row.querySelector("[data-ai]")];
        if (manual) manual.onclick = act(async () => answer(unknown, (await api(`/api/v2/unknowns/draft?plan=${encodeURIComponent(plan.plan)}&unknown=${encodeURIComponent(unknown.id)}`)).handler));
        if (ai) ai.onclick = act(() => askAi(unknown));
      });
    }
    function modal(title, body) {
      const box = document.createElement("dialog");
      box.className = "ws-dialog v2-dialog";
      box.setAttribute("aria-label", title);
      box.innerHTML = `<form><h2>${esc(title)}</h2>${body}</form>`;
      box.addEventListener("close", () => box.remove());
      box.querySelectorAll("[data-cancel]").forEach((b) => { b.onclick = () => box.close(); });
      document.body.append(box);
      box.showModal();
      return { box, form: box.querySelector("form"), find: (name) => box.querySelector(`[data-m="${name}"]`) };
    }
    function answer(unknown, handler, proposed) {
      const target = plan;
      const { box, form, find } = modal(proposed ? "Revisa la propuesta de la IA" : "Respuesta simulada", `<p>${esc(unknown.summary)}</p><p class="mut small">${proposed ? "No se usará hasta que la guardes. Puedes corregirla." : "Escribe datos inventados."} Se guarda en <code>.chipchop/fixtures/</code>.</p>` +
        `<label class="f">Respuesta (JSON)<textarea name="handler" rows="16" spellcheck="false" required></textarea></label><div role="alert" class="v2-pre v2-error" data-m="error"></div>` +
        `<div class="row"><button type="button" class="btn" ${proposed ? 'data-m="discard">Descartar' : "data-cancel>Cancelar"}</button><button class="btn p">Guardar</button></div>`);
      form.handler.value = JSON.stringify(handler, null, 2);
      if (proposed) find("discard").onclick = act(async () => {
        const { unknowns } = await api("/api/v2/unknowns/discard", "POST", { plan: target.plan, unknown: unknown.id });
        box.close();
        if (plan === target) drawUnknowns(unknowns);
      });
      form.onsubmit = async (event) => {
        event.preventDefault();
        find("error").textContent = "";
        try {
          const { unknowns } = await api("/api/v2/unknowns/answer", "POST", { plan: target.plan, unknown: unknown.id, handler: JSON.parse(form.handler.value) });
          box.close();
          showFailure();
          if (plan === target) drawUnknowns(unknowns);
          $("message").innerHTML = `<div class="banner" role="status"><b>Respuesta guardada.</b><span class="grow">${demo?.plan === target.plan ? "Pulsa «Volver a los datos iniciales» para usarla en la demo abierta." : "Se usará en la próxima demo o captura."}</span></div>`;
        } catch (error) {
          find("error").textContent = error instanceof SyntaxError ? `No es un JSON válido: ${error.message}` : error.message;
        }
      };
    }
    async function askAi(unknown) {
      const target = plan;
      const providers = await api("/api/v2/providers");
      if (!providers.length) return notify("No hay ningún proveedor de IA configurado en .chipchop/ai.yaml.");
      const { box, form, find } = modal("Preguntar a la IA", `<p>${esc(unknown.summary)}</p><div class="row v2-end"><label class="f">Proveedor<select name="provider">${providers.map((p) => `<option value="${esc(p.id)}">${esc(p.id)}</option>`).join("")}</select></label>` +
        `<label class="f">Modelo<input type="text" name="model" placeholder="El predeterminado" autocomplete="off"></label><button type="button" class="btn" data-m="preview">Ver qué se enviaría</button></div><div role="alert" class="v2-pre v2-error" data-m="error"></div><div data-m="question"></div>` +
        `<div class="row"><button type="button" class="btn" data-cancel>Cancelar</button><button class="btn p" data-m="send" disabled>Enviar</button></div>`);
      let shown = 0;
      const choice = () => ({ plan: target.plan, unknown: unknown.id, provider: form.provider.value, ...(form.model.value.trim() ? { model: form.model.value.trim() } : {}) });
      // Another provider or model is another permission: what was accepted no longer counts.
      const forget = () => { shown++; find("question").innerHTML = ""; find("send").disabled = true; };
      form.provider.onchange = form.model.oninput = forget;
      find("preview").onclick = async () => {
        forget();
        const mine = shown;
        find("error").textContent = "";
        find("preview").disabled = true;
        try {
          const q = await api("/api/v2/unknowns/preview", "POST", choice());
          if (mine !== shown) return;
          const notes = [...q.notes, ...(q.capabilities.reportsCost ? [] : ["El proveedor no informa del coste."])];
          find("question").innerHTML = `<div class="small mut">Esto es exactamente lo que recibirá ${esc(q.provider)}${q.model ? ` (${esc(q.model)})` : ""}</div><pre class="log" tabindex="0">${esc(q.prompt)}</pre>` +
            `${notes.length ? `<ul class="small">${notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}<div class="row"><label class="f">Máximo de llamadas<input type="number" name="maxCalls" min="1" max="10" value="1" required></label>` +
            `${q.capabilities.reportsCost ? '<label class="f">Límite en dólares (opcional)<input type="number" name="maxCostUsd" min="0.01" step="0.01"></label>' : ""}</div>` +
            `<label class="v2-check"><input type="checkbox" required> Autorizo enviar este texto a ${esc(q.provider)}.</label>` +
            `${q.capabilities.enforcesHardBudget ? "" : '<label class="v2-check"><input type="checkbox" name="soft" required> Entiendo que el proveedor puede superar el límite.</label>'}` +
            `${q.attempted ? '<label class="v2-check"><input type="checkbox" name="retry" required> Ya se preguntó con este mismo código. Quiero repetirlo.</label>' : ""}`;
          find("send").disabled = false;
        } catch (error) {
          find("error").textContent = error.message;
        } finally {
          find("preview").disabled = false;
        }
      };
      form.onsubmit = act2(async () => {
        const body = { ...choice(), authorizeAi: true, maxCalls: Number(form.maxCalls.value), acceptSoftBudget: !!form.soft?.checked, retry: !!form.retry?.checked, ...(form.maxCostUsd?.value ? { maxCostUsd: Number(form.maxCostUsd.value) } : {}) };
        box.close();
        const result = await run("Preguntar a la IA", "unknowns/ask", body);
        if (!result) return;
        if (result.answer.result === "proposal") answer(unknown, result.answer.handler, true);
        else showFailure({ message: result.answer.reason, hint: "Puedes responder a mano." });
      });
    }
    const act2 = (work) => (event) => { event.preventDefault(); act(work)(); };

    // ---------- start ----------
    async function restore(project) {
      const task = (project.jobs || []).find((j) => j.title.startsWith("v2-") && j.status === "running");
      const saved = sessionStorage.getItem(SAVED);
      const open_ = async () => {
        if (!saved) return;
        try { await open(await api(`/api/v2/plan?plan=${encodeURIComponent(saved)}`)); } catch { sessionStorage.removeItem(SAVED); }
      };
      await open_();
      setDemo((await api("/api/v2/demo")).demo);
      if (!task) return;
      setBusy(true);
      try {
        const { result } = await follow(task.id, "Tarea en marcha", task);
        if (task.title === "v2-analyze" && result?.ok) await open(result.plan);
        else if (plan) await refresh();
        if (result?.failure && !result.failure.permissions?.length) showFailure(result.failure);
        setDemo((await api("/api/v2/demo")).demo);
      } finally {
        setBusy(false);
      }
    }
    function mount(project) {
      if (mounted) return;
      mounted = true;
      const refs = project.refs ? [...project.refs.branches, ...project.refs.tags] : [];
      panel.innerHTML = `<div><h1>Explorar una rama</h1><p class="sub">Analizar solo lee el código: no ejecuta nada, no usa IA y no toca tu carpeta.</p></div>` +
        `<form class="card" data-v="form"><div class="row v2-end"><label class="f v2-ref">Rama, etiqueta o commit<input type="text" data-v="ref" list="v2-refs" required autocomplete="off" spellcheck="false" value="${esc(project.branchPair?.head || refs[0] || "")}"></label>` +
        `<label class="f">Datos de ejemplo<select data-v="scenario" disabled><option>Los predeterminados</option></select></label><button class="btn p" data-task>Analizar</button></div><datalist id="v2-refs">${refs.map((r) => `<option value="${esc(r)}"></option>`).join("")}</datalist></form>` +
        `<div data-v="run" hidden></div><div data-v="message"></div><div data-v="revision"></div>` +
        `<div data-v="work" class="v2-work" hidden><div class="v2-tabs" role="group" aria-label="Qué ver de la rama">${TABS.map(([id, name]) => `<button type="button" data-sub="${id}">${name}</button>`).join("")}</div><div data-v="view" class="v2-work"></div><div data-v="unknowns"></div></div>`;
      $("form").onsubmit = act2(() => analyze($("ref").value.trim()));
      $("scenario").onchange = act(() => analyze(plan.ref, $("scenario").value));
      panel.querySelectorAll("[data-sub]").forEach((b) => { b.onclick = () => { tab = b.dataset.sub; drawTab(); }; });
      act(() => restore(project))();
    }
    return { mount };
  };
})();
