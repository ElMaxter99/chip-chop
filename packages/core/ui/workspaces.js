(function () {
  "use strict";
  window.ChipWorkspaces = function (host, o) {
    var items = [], tasks = [], projectReports = [], selected = "", pending = null, activeRuns = new Map(), loaded = false;
    var desktop = typeof window.chipchop?.invoke === "function";
    if (desktop) selected = sessionStorage.getItem("chipchop.workspace") || "";
    function select(id) {
      selected = id;
      if (desktop) sessionStorage.setItem("chipchop.workspace", id);
    }
    var esc = o.escape;
    function reportLink(report, label) {
      return '<a class="btn ws-link" href="/reports/' + encodeURIComponent(report.dir) + '/report.html" target="_blank" rel="noopener">' + esc(label) + '</a>';
    }
    function sha(commit) { return '<code>' + esc(commit ? commit.slice(0, 7) : "Sin resolver") + '</code>'; }
    function date(value) { return new Date(value).toLocaleDateString("es", { day: "numeric", month: "short", year: "numeric" }); }
    function count(value, unit, plural) { return value + " " + (value === 1 ? unit : plural || unit + "s"); }
    function label(item) {
      if (tasks.some(function (t) { return t.workspaceId === item.id && t.status === "running"; })) return ["En curso", "in"];
      if (item.branches.some(function (b) { return b.state === "unavailable"; })) return ["Rama no disponible", "er"];
      if (item.branches.some(function (b) { return b.state === "outdated"; })) return ["Requiere actualización", "wa"];
      if (item.report) return item.report.failed > 0 ? ["Informe parcial", "wa"] : ["Informe disponible", "ok"];
      if (item.branches.some(function (b) { return b.state === "failed"; })) return ["Requiere atención", "wa"];
      return ["Pendiente", ""];
    }
    function status(text, kind) { return '<span class="badge ' + (kind || "") + '">' + esc(text) + '</span>'; }
    function workspaceButton(item) {
      var state = label(item);
      return '<button class="ws-nav-item" data-space="' + item.id + '"' + (selected === item.id ? ' aria-current="true"' : '') + '><b>' + esc(item.name) + '</b><small>' + esc(state[0]) + '</small></button>';
    }
    function landing() {
      var names = new Map(items.flatMap(function (item) { return item.reports.map(function (report) { return [report.dir, item.name]; }); }));
      var recent = projectReports.slice(0, 4);
      return '<div class="ws-heading"><div><h1>Espacios de trabajo</h1><p class="sub">Guarda las ramas que quieres comparar y consulta sus informes.</p></div><button class="btn p" data-ws-action="new">Nuevo espacio</button></div>' +
        (items.length ? '<div class="ws-grid">' + items.map(function (item) {
          return '<article class="card ws-tile">' + status.apply(null, label(item)) + '<h2>' + esc(item.name) + '</h2><p class="mut">' + esc(item.base) + ' → ' + esc(item.head) + '</p><button class="ws-text" data-space="' + item.id + '">Abrir espacio</button></article>';
        }).join("") + '</div>' : '<div class="card"><h2>Prepara tu primera comparación</h2><p class="mut">Crea un espacio con una rama base y la rama que quieres revisar.</p></div>') +
        '<div class="ws-heading"><h2>Informes recientes</h2><button class="ws-text" data-ws-tab="informes">Ver todos</button></div>' +
        (recent.length ? recent.map(function (report) {
          return '<div class="card ws-report"><div><b>' + esc(names.get(report.dir) || report.base + " → " + report.head) + '</b><div class="small mut">' + sha(report.baseCommit) + ' → ' + sha(report.headCommit) + ' · ' + esc(date(report.generatedAt)) + '</div></div>' + reportLink(report, "Abrir informe") + '</div>';
        }).join("") : '<p class="mut">Los informes generados aparecerán aquí.</p>');
    }
    function branchLine(branch, index) {
      return '<div class="ws-branch"><span class="small mut">' + (index ? "Rama a comparar" : "Rama base") + '</span><div><b>' + esc(branch.ref) + '</b> ' + sha(branch.commit) + '</div></div>';
    }
    function guide(item) {
      var stale = item.branches.filter(function (b) { return b.state === "outdated"; });
      var blocked = item.branches.some(function (b) { return b.state === "unavailable"; });
      var reuse = item.branches.filter(function (b) { return b.state === "ready"; });
      var ready = item.branches.every(function (b) { return b.state === "ready"; });
      var prepared = item.branches.every(function (b) { return b.last && b.last.built && b.state !== "outdated" && b.state !== "unavailable"; });
      var known = item.catalog && item.catalog.states > 0;
      var missingMocks = item.branches.reduce(function (n, b) { return n + (b.state === "ready" || b.state === "failed" ? b.last && b.last.unmocked || 0 : 0); }, 0);
      var failures = item.branches.filter(function (b) { return b.state === "failed"; });
      var branchErrors = failures.flatMap(function (b) {
        return b.last.error ? [b.ref + " · " + b.last.error] : b.last.failed ? [b.ref + " · " + b.last.failed + " estados fallidos"] : [];
      });
      var latest = item.report || item.reports[0];
      var partial = item.report && item.report.failed > 0;
      var coverage = latest && latest.pairs !== undefined
        ? count(latest.pairs, "par de capturas", "pares de capturas") + (latest.failed ? " · " + count(latest.failed, "comparación incompleta", "comparaciones incompletas") : "")
        : "";
      var rerun = item.report ? "Generar otro informe" : stale.length ? "Actualizar y continuar" : "Preparar y generar informe";
      var complete = function (title, copy, text, kind) {
        return '<li><div><h3>' + title + '</h3><p>' + copy + '</p>' + status(text, kind) + '</div></li>';
      };
      return '<div class="ws-crumb"><button class="ws-text" data-ws-action="list">Espacios de trabajo</button><span> / </span>' + esc(item.name) + '</div>' +
        '<div class="ws-heading"><div><h1>' + esc(item.name) + '</h1><p class="sub">' + (item.mode === "flow-audit" ? "Auditoría de flujos" : "Comparación visual") + '</p></div><button class="btn" data-ws-action="edit">Editar espacio</button></div>' +
        '<div class="ws-branches">' + item.branches.map(branchLine).join('<span class="ws-arrow" aria-hidden="true">→</span>') + '</div>' +
        (stale.length ? '<div class="banner wa ws-drift"><div><b>Hay resultados desactualizados</b>' + stale.map(function (b) {
          return '<p>' + esc(b.ref) + ' · ' + (b.last.commit !== b.commit ? sha(b.last.commit) + ' → ' + sha(b.commit) : "Cambió la configuración, el catálogo o el motor de captura.") + '</p>';
        }).join("") + '</div></div>' : '') +
        '<div class="ws-guide"><div class="card"><h2>Camino al informe</h2><ol class="ws-timeline">' +
        complete("Preparar las ramas", prepared ? "Las dos ramas ya arrancaron con la configuración actual." : blocked ? "Edita el espacio para elegir las ramas disponibles." : "Chip Chop detectará cómo compilar y arrancar cada rama.", blocked ? "Rama no disponible" : prepared ? "Listas" : stale.length ? "Por actualizar" : "Pendiente", blocked ? "er" : prepared ? "ok" : stale.length ? "wa" : "") +
        complete("Completar estados y mocks", known ? count(item.catalog.states, "estado") + " · " + count(item.catalog.flows, "flujo") + " · " + count(item.catalog.mocks, "mock") + " en el catálogo del proyecto." + (missingMocks ? " Hay " + missingMocks + " peticiones sin mock en las últimas capturas." : "") : "La IA preparará el catálogo para las capturas.", missingMocks ? "Revisar mocks" : !known ? "Pendiente" : ready ? "Verificados en captura" : "Por verificar", missingMocks ? "wa" : ready && known ? "ok" : "") +
        complete("Validar las capturas", item.branches.map(function (b) { return esc(b.ref) + " · " + (b.state === "ready" ? b.last.captures + " capturas" : b.state === "outdated" ? "Desactualizadas" : b.state === "failed" ? "Revisar ejecución" : "En espera"); }).join("<br>"), ready ? "Verificadas" : failures.length ? "Requiere atención" : "En espera", ready ? "ok" : failures.length ? "wa" : "") +
        complete("Generar el informe", item.report ? coverage || "Informe guardado con los commits actuales." : "Compara los pares de capturas y conserva el resultado en el historial.", partial ? "Informe parcial" : item.report ? "Disponible" : "En espera", partial ? "wa" : item.report ? "ok" : "") +
        '</ol>' + (branchErrors.length ? '<details class="ws-failures"><summary>Ver fallos de la última ejecución</summary><pre class="log">' + esc(branchErrors.join("\n")) + '</pre></details>' : "") + '</div>' +
        '<div class="ws-next"><div class="card ws-next-card"><h2>Qué se ejecutará ahora</h2>' +
        (blocked ? '<p class="mut">Edita las ramas del espacio para continuar.</p>' : '<ol>' + (!known ? '<li>Generar los estados, flujos y mocks.</li>' : '') + '<li>' +
        (reuse.length ? 'Reutilizar capturas vigentes de ' + reuse.map(function (b) { return esc(b.ref); }).join(" y ") + '.' : 'Compilar y capturar las dos ramas.') +
        '</li>' + (reuse.length && !ready ? '<li>Actualizar las ramas con capturas pendientes.</li>' : '') +
        '<li>Validar los pares y guardar el informe.</li></ol><button class="btn p" data-ws-action="run">' + rerun + '</button>' +
        (missingMocks || failures.length ? '<button class="ws-text" data-ws-action="regenerate">Revisar catálogo con IA y reintentar</button>' : '')) + '</div>' +
        (latest ? '<div class="card ws-history"><h2>' + (item.report ? "Informe actual" : "Último informe") + '</h2><p class="small mut">' + sha(latest.baseCommit) + ' → ' + sha(latest.headCommit) + ' · ' + esc(date(latest.generatedAt)) + '</p>' + reportLink(latest, item.report ? "Abrir informe" : "Ver informe anterior") +
        (item.reports.length > 1 ? '<details><summary>Historial de informes</summary>' + item.reports.filter(function (report) { return report.dir !== latest.dir; }).map(function (report) { return '<p>' + sha(report.baseCommit) + ' → ' + sha(report.headCommit) + ' ' + reportLink(report, "Abrir") + '</p>'; }).join("") + '</details>' : "") + '</div>' : '') + '</div></div>';
    }
    function render() {
      var choice = items.find(function (item) { return item.id === selected; });
      host.innerHTML = '<div class="ws-shell"><aside class="ws-sidebar"><div class="ws-heading"><b>Espacios guardados</b><button class="btn" data-ws-action="new" aria-label="Nuevo espacio de trabajo">+</button></div>' +
        items.map(workspaceButton).join("") + '<button class="ws-text" data-ws-action="list">Ver todos los espacios</button></aside><div class="ws-content">' +
        (choice ? guide(choice) : landing()) + '<div data-ws-run-host></div></div></div>';
      var latest = tasks.filter(function (t) { return t.workspaceId === selected; }).at(-1);
      if (latest) attach(latest);
    }
    function refresh() {
      if (pending) return pending;
      if (!loaded) host.innerHTML = o.loading("Abriendo los espacios…", "Consultamos las ramas y los informes guardados.");
      pending = Promise.all([o.api("/api/workspaces"), o.api("/api/reports").catch(function () { return projectReports; })]).then(function (results) {
        var response = results[0];
        items = response.items;
        tasks = response.tasks;
        projectReports = results[1];
        loaded = true;
        render();
      }, function (error) {
        if (loaded) return o.notify(error);
        o.viewError(host, "No se pudieron cargar los espacios", error, refresh);
      }).finally(function () { pending = null; });
      return pending;
    }
    function attach(task) {
      var existing = activeRuns.get(task.id);
      var mount = host.querySelector("[data-ws-run-host]");
      if (task.status === "running") host.querySelectorAll('[data-ws-action="run"],[data-ws-action="regenerate"]').forEach(function (b) { b.disabled = true; });
      if (existing) { existing.attach(mount); return; }
      var run = window.ChipRun.start({ host: mount, title: "Preparar y generar informe", plain: true, autoOpen: Boolean(task.autoOpen), startedAt: task.startedAt });
      activeRuns.set(task.id, run);
      o.watch(task.id, run.push, task.canCancel ? run : null, task.cancelling).then(function (completed) {
        run.finish(completed.status, completed.result, completed.finishedAt);
        return refresh().then(o.reloadProject);
      }, function (error) {
        run.push(error.message); run.finish("failed"); refresh();
      });
    }
    function edit(current) {
      var modal = document.createElement("dialog");
      modal.className = "ws-dialog";
      var p = o.project(), refs = (p.refs && p.refs.branches || []).concat(p.refs && p.refs.tags || []);
      var defaults = o.branches();
      modal.setAttribute("aria-label", current ? "Editar espacio" : "Nuevo espacio de trabajo");
      modal.innerHTML = '<form><h2>' + (current ? "Editar espacio" : "Nuevo espacio de trabajo") + '</h2>' +
        '<label class="f">Nombre<input name="name" type="text" required maxlength="100" value="' + esc(current ? current.name : "") + '"></label>' +
        '<label class="f">Rama base<input name="base" list="ws-refs" type="text" required value="' + esc(current ? current.base : defaults.base || "") + '"></label>' +
        '<label class="f">Rama a comparar<input name="head" list="ws-refs" type="text" required value="' + esc(current ? current.head : defaults.head || "") + '"></label>' +
        '<datalist id="ws-refs">' + refs.map(function (ref) { return '<option value="' + esc(ref) + '">'; }).join("") + '</datalist>' +
        '<label class="f">Modo<select name="mode"><option value="restyle">Comparación visual</option><option value="flow-audit">Auditar flujos</option></select></label>' +
        '<p class="small" role="status"></p><div class="row"><button class="btn" type="button" data-close>Volver</button><button class="btn p" type="submit">Guardar espacio</button></div></form>';
      document.body.appendChild(modal);
      var form = modal.querySelector("form");
      if (current) form.elements.mode.value = current.mode;
      modal.querySelector("[data-close]").onclick = function () { modal.close(); };
      modal.onclose = function () { modal.remove(); };
      form.onsubmit = function (event) {
        event.preventDefault();
        var button = form.querySelector('button[type="submit"]');
        button.disabled = true;
        o.api("/api/workspaces" + (current ? "/" + current.id : ""), "POST", Object.fromEntries(new FormData(form))).then(function (saved) {
          select(saved.id);
          modal.close();
          refresh();
        }, function (error) { form.querySelector('[role="status"]').textContent = error.message; button.disabled = false; });
      };
      modal.showModal();
    }
    host.addEventListener("click", function (event) {
      var button = event.target.closest("button");
      if (!button) return;
      var choice = items.find(function (item) { return item.id === selected; });
      var action = button.dataset.wsAction;
      if (button.dataset.wsTab) return o.show(button.dataset.wsTab);
      if (button.dataset.space || action === "list") { select(button.dataset.space || ""); render(); return; }
      if (action === "new" || action === "edit") return edit(action === "edit" ? choice : null);
      if ((action === "run" || action === "regenerate") && choice) {
        button.disabled = true;
        o.authorize(choice, action === "regenerate").then(function (approved) {
          if (!approved) return;
          return o.api("/api/workspaces/" + choice.id + "/run", "POST", { authorizeExecution: true, regenerate: action === "regenerate" }).then(function (response) {
            var task = { id: response.job, workspaceId: choice.id, status: "running", canCancel: true, startedAt: Date.now(), autoOpen: true };
            tasks.push(task);
            if (selected === choice.id) render();
          });
        }).catch(o.notify).finally(function () {
          if (button.isConnected) button.disabled = false;
        });
      }
    });
    return { refresh: refresh, home: function () { select(""); return refresh(); } };
  };
})();
