(function () {
  "use strict";
  var token = new URLSearchParams(location.search).get("token") || "";
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); };
  var badge = function (t, k) { return '<span class="badge ' + (k || "") + '">' + esc(t) + "</span>"; };
  var TR = [["needs >= 22", "hace falta 22 o superior"], ["not found on PATH (only needed if a stage uses it)", "no encontrado (solo hace falta si una etapa lo usa)"], ["not found on PATH", "no encontrado"], ["not installed. Run: npx playwright install chromium", "no instalado. Ejecuta: npx playwright install chromium"]];
  var tr = function (s) { TR.forEach(function (p) { s = s.replace(p[0], p[1]); }); return s; };
  var STAGES = [["discover", "Descubrir pantallas", "Detecta rutas y modales para el catálogo."], ["flows", "Crear flujos", "Define los pasos para recorrer la aplicación."], ["mocks", "Preparar mocks", "Simula las respuestas del backend durante las capturas."], ["repair", "Reparar el catálogo", "Corrige los errores que detecta la validación."]];
  var project = {}, ai = null, aiInfo = null, update = null, lastCompare = null;

  var branchPair = null, validation = null;

  function api(path, method, body, keepalive) {
    return fetch(path + (path.indexOf("?") < 0 ? "?" : "&") + "token=" + token, {
      method: method || "GET", headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined, keepalive: !!keepalive
    }).then(function (r) { return r.json().then(function (j) { if (!r.ok) { var er = new Error(j.error || r.status); er.code = j.code; er.problems = j.problems; throw er; } return j; }); });
  }
  function watchJob(id, onLine, run, cancelling) {
    if (run) run.setCancel(function () { return api("/api/jobs/" + id + "/cancel", "POST"); }, cancelling);
    return new Promise(function (resolve, reject) {
      var es = new EventSource("/api/jobs/" + id + "/events?token=" + token);
      es.onmessage = function (e) { if (onLine) onLine(JSON.parse(e.data)); };
      es.addEventListener("end", function () {
        es.close();
        api("/api/jobs/" + id).then(resolve, reject);
      });
      es.onerror = function () {
        if (es.readyState === EventSource.CLOSED) reject(new Error("No se pudo recuperar el progreso. Vuelve a abrir el proyecto para consultar la tarea."));
      };
    });
  }
  function job(path, body, onLine, run) {
    return api(path, "POST", body).then(function (r) { return watchJob(r.job, onLine, run); });
  }

  // ---------- diálogos y progreso (comunes) ----------
  function dialog(o) {
    return new Promise(function (resolve) {
      var prev = document.activeElement, back = document.createElement("div"), kind = o.kind || "wa";
      var btns = o.buttons || [{ label: "Entendido", primary: true, value: true }];
      back.className = "modal-back";
      back.innerHTML = '<div class="modal ' + kind + '" role="alertdialog" aria-modal="true" aria-labelledby="mt" aria-describedby="mb"><div class="modal-h"><span class="modal-i" aria-hidden="true">' + (kind === "ok" ? "✓" : "!") + '</span><h2 id="mt">' + esc(o.title || "") + '</h2></div><div class="modal-b" id="mb">' + esc(o.message || "") + (o.detail ? '<div class="modal-d">' + esc(o.detail) + "</div>" : "") + '</div><div class="modal-f">' + btns.map(function (b, i) { return '<button class="btn' + (b.primary ? " p" : "") + '" data-i="' + i + '">' + esc(b.label) + "</button>"; }).join("") + "</div></div>";
      document.body.appendChild(back);
      var all = back.querySelectorAll("button"), first = back.querySelector(".p") || all[0];
      function close(v) { document.removeEventListener("keydown", key, true); back.remove(); if (prev && prev.focus) prev.focus(); resolve(v); }
      function key(e) {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(btns[btns.length > 1 ? 0 : 0].value); }
        else if (e.key === "Tab") { var f = all[0], l = all[all.length - 1]; if (e.shiftKey && document.activeElement === f) { e.preventDefault(); l.focus(); } else if (!e.shiftKey && document.activeElement === l) { e.preventDefault(); f.focus(); } }
      }
      document.addEventListener("keydown", key, true);
      all.forEach(function (b) { b.onclick = function () { close(btns[+b.dataset.i].value); }; });
      first.focus();
    });
  }
  function authorizeExecution(message, pair) {
    var detail = pair ? "Ramas seleccionadas: " + pair.base + " y " + pair.head + "." : "";
    return dialog({ title: "Autorizar ejecución", message: message, detail: detail, buttons: [
      { label: "Volver", value: false },
      { label: "Autorizar y continuar", value: true, primary: true }
    ] });
  }
  var buildNotice = "Chip Chop detectará cómo arrancar cada rama e instalará dependencias y ejecutará los comandos del proyecto en copias temporales. Si hay varias páginas candidatas, podrá enviar al proveedor de IA los nombres de las páginas y los scripts de compilación. Autoriza si confías en el código de ambas ramas.";
  // Traduce los errores técnicos más típicos a algo que se entienda.
  function friendly(m) {
    m = String(m || "").replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
    if (/another job is still running|otra tarea/i.test(m)) return "Ya hay otra tarea en marcha (captura, comparación, IA o actualización). Espera a que termine y vuelve a intentarlo.";
    if (/fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|network/i.test(m)) return "No hay conexión con GitHub. Comprueba tu red o el proxy y vuelve a intentarlo.";
    return m;
  }
  function notify(e, title) { return dialog({ kind: "er", title: title || "No se ha podido completar", message: friendly(e && e.message ? e.message : e) }); }
  function busy(btn, fn) {
    btn.disabled = true;
    var done = function () { btn.disabled = false; };
    fn().then(done, function (e) { done(); notify(e); });
  }

  // ---------- tabs ----------
  function loading(title, detail) {
    return '<div class="view-loading" role="status"><span class="chop-loading" aria-hidden="true"></span><div><b>' + esc(title) + '</b><div class="small mut">' + esc(detail) + '</div></div></div>';
  }
  function viewError(el, title, error, retry) {
    el.innerHTML = '<div class="banner er" role="alert"><div class="grow"><b>' + esc(title) + '</b><div class="small">' + esc(error.message || error) + '</div></div><button class="btn">Reintentar</button></div>';
    el.querySelector("button").onclick = retry;
  }
  function show(tab) {
    document.querySelectorAll("[data-tab]").forEach(function (b) {
      var active = b.dataset.tab === tab || (b.dataset.tab === "configuracion" && ["proyecto", "ia", "comparar"].includes(tab));
      b.classList.toggle("on", active);
      if (active) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    });
    document.querySelectorAll(".tab").forEach(function (t) { t.hidden = t.id !== tab; });
    if (!isDesktop) {
      var section = tab === "ia" ? "ia" : tab === "actualizar" ? "ajustes" : "proyectos";
      document.querySelectorAll(".app-nav [data-home]").forEach(function (b) {
        var active = b.dataset.home === section;
        b.classList.toggle("on", active);
        if (active) b.setAttribute("aria-current", "true");
        else b.removeAttribute("aria-current");
      });
    }
    if (tab === "ia") renderIa();
    if (tab === "informes") renderReports();
    if (tab === "actualizar") renderUpdate();
    if (tab === "espacios") workspacePanel.refresh();
  }
  document.querySelectorAll("[data-tab]").forEach(function (b) { b.addEventListener("click", function () { show(b.dataset.tab); }); });
  var isDesktop = typeof window.chipchop?.invoke === "function";
  function openSection(section) {
    if (isDesktop) {
      window.open("chipchop-home://" + (section === "proyectos" ? "go" : section));
    } else if (section === "proyectos") {
      workspacePanel.home();
      show("espacios");
    } else {
      show(section === "ia" ? "ia" : "actualizar");
    }
  }
  document.querySelectorAll("[data-home]").forEach(function (b) { b.addEventListener("click", function () { openSection(b.dataset.home); }); });
  $("cc-home").onclick = function () { openSection("proyectos"); };

  // ---------- banner ----------
  function renderBanner() {
    var b = $("banner");
    if (!update || !update.available) { b.hidden = true; $("ver").innerHTML = "v" + esc(project.version || ""); return; }
    $("ver").innerHTML = "v" + esc(project.version) + " " + badge(update.latest + " disponible", "wa");
    b.hidden = false; b.className = "banner";
    b.innerHTML = "<strong>Versión nueva " + esc(update.latest) + (update.prerelease ? " (candidata)" : "") + '</strong><span class="grow">Se instala con un clic y se reinicia chip-chop.</span><button class="btn p" id="bn">Actualizar ahora</button>';
    $("bn").onclick = function () { runUpdate(); };
  }
  // Mismo flujo desde el aviso de arriba y desde la pestaña Actualizar: ventana con el progreso.
  function runUpdate() {
    return window.ChipUpdate.run(function (push) {
      return job("/api/update/install", {}, push).then(function (r) { if (r.status === "done") return r.result; throw new Error(""); });
    }).then(function (r) { return checkUpdate().then(function () { return r; }); });
  }
  function checkUpdate() {
    return api("/api/update").then(function (u) { update = u; renderBanner(); return u; }).catch(function (e) { update = { error: e.message, available: false }; renderBanner(); return update; });
  }

  // ---------- Proyecto ----------
  function step(n, title, sub, status, action) {
    return '<div class="card step"><span class="num">' + n + '</span><div><b>' + title + '</b><span class="mut">' + sub + '</span></div><div class="st">' + status + '</div><div class="act">' + action + "</div></div>";
  }
  // Sin herramienta o modelo utilizable no se lanza la IA: se explica y se lleva al usuario a la configuración.
  function needAiConfig(probs) {
    return dialog({ kind: "wa", title: "Configura la IA para continuar", message: "Lo que estaba elegido ya no se puede usar:", detail: probs.map(function (p) { return "• " + (p.stage ? p.stage + ": " : "") + p.message; }).join("\n"), buttons: [{ label: "Ir a la configuración de IA", primary: true, value: true }] }).then(function () { show("ia"); });
  }
  function setBranch(side, ref) {
    branchPair[side] = ref;
    api("/api/project/branches", "PUT", { side: side, ref: ref }, true).catch(function (e) {
      notify(e, "No se pudo guardar la rama");
    });
    [side, "project-" + side].forEach(function (id) {
      var input = $(id);
      if (!input) return;
      input.value = ref;
      input.parentNode.querySelector(".md-trigger span").textContent = ref || "Elige una rama";
    });
    renderValidation();
  }
  function renderValidation() {
    var panel = $("validation-result");
    if (!panel) return;
    var r = validation && validation.base === branchPair.base && validation.head === branchPair.head ? validation.result : null;
    var status = badge("Sin comprobar");
    if (r) {
      if (r.cancelled) status = badge("Cancelada", "wa");
      else if (r.ok) status = r.branches.some(function (branch) { return branch.unmocked > 0; })
        ? badge("Capturas con peticiones sin mock", "wa") : badge("Capturas verificadas", "ok");
      else if (!r.branches.length) status = badge("Catálogo con errores", "er");
      else if (r.pairs) status = badge("Hay capturas fallidas", "wa");
      else status = badge("Sin pares de capturas", "er");
    }
    $("valst").innerHTML = status;
    if ($("compare-validation")) $("compare-validation").innerHTML = project.hasCatalog ? status : "";
    panel.hidden = !r;
    panel.innerHTML = r ? '<h2>Resultado de la validación</h2><p>' + r.pairs + ' pares de capturas comparables</p>' +
      r.branches.map(function (b) {
        return '<div class="card"><b>' + esc(b.ref) + '</b><p>' + b.captured + ' capturas · ' + b.failed + ' estados fallidos' +
          (b.unmocked ? ' · ' + b.unmocked + ' peticiones sin mock' : '') + '</p>' +
          (b.error ? '<p class="small">' + esc(b.error) + '</p>' : '') +
          (b.missingMocks && b.missingMocks.length ? '<details><summary>Peticiones bloqueadas sin mock</summary><ul>' + b.missingMocks.map(function (request) { return '<li><code>' + esc(request) + '</code></li>'; }).join("") + '</ul></details>' : '') +
          (b.preview ? '<img style="max-width:100%;max-height:240px" alt="' + esc(b.preview.id + " · " + b.preview.viewport) + '" src="data:image/png;base64,' + esc(b.preview.png) + '">' : '') + '</div>';
      }).join("") + (r.cancelled ? '<div class="banner wa"><b>Validación cancelada</b><span>Capturas parciales guardadas en <code>' + esc(r.partialDir) + '</code></span></div>' : "") + (r.text ? '<pre class="log">' + esc(r.text) + '</pre>' : '') : "";
  }
  function validatePair(pair) {
    if (!pair.base || !pair.head) return notify("Selecciona las dos ramas que quieres comprobar.");
    return authorizeExecution(buildNotice, pair).then(function (approved) {
      if (!approved) return;
      validation = null;
      renderValidation();
      var rn = window.ChipRun.start({ host: $("validation-run"), title: "Validar capturas", plain: true });
      return job("/api/validate/captures", Object.assign({ authorizeExecution: true, allowAiRuntime: true }, pair), rn.push, rn).then(function (r) {
        rn.finish(r.status, r.result, r.finishedAt);
        completeValidation(r);
      }, function (e) { rn.finish("failed"); throw e; });
    });
  }
  var restored = new Map();
  var taskPanels = {
    ai: { host: "genRun", button: "gen", title: "Generar con IA" },
    validate: { host: "validation-run", button: "val", title: "Validar capturas" },
    compare: { host: "cmpRun", button: "cmp", title: "Comparar ramas" }
  };
  function completeValidation(task) {
    if (task.result && task.pair) {
      validation = { base: task.pair.base, head: task.pair.head, result: task.result };
      renderValidation();
    }
  }
  function restoreTask(task, autoOpen) {
    var panel = task && taskPanels[task.title];
    if (!panel) return;
    if (restored.has(task.id)) return restored.get(task.id);
    var rn = window.ChipRun.start({ host: $(panel.host), title: panel.title, plain: task.title !== "ai", autoOpen: Boolean(autoOpen), startedAt: task.startedAt });
    var entry = { run: rn, panel: panel, running: task.status === "running" };
    restored.set(task.id, entry);
    if (entry.running) $(panel.button).disabled = true;
    entry.done = watchJob(task.id, rn.push, task.canCancel ? rn : null, task.cancelling).then(function (completed) {
      entry.running = false;
      rn.finish(completed.status, completed.result, completed.finishedAt);
      $(panel.button).disabled = task.title !== "compare" && !project.hasCatalog;
      if (task.title === "validate") completeValidation(completed);
      if (task.title === "compare" && completed.result) showResult(completed.result);
      if (task.title === "ai" && task.status === "running") {
        return load().then(function () {
          var next = project.jobs.find(function (j) { return j.title === "validate" && j.startedAt >= completed.finishedAt; });
          if (next) restoreTask(next);
        });
      }
    }).catch(function (error) {
      entry.running = false;
      rn.push(error.message); rn.finish("failed");
      $(panel.button).disabled = task.title !== "compare" && !project.hasCatalog;
    });
    return entry;
  }
  function attachTaskViews() {
    (project.jobs || []).forEach(function (task) {
      var entry = restored.get(task.id);
      if (!entry) return;
      entry.run.attach($(entry.panel.host));
      if (entry.running) $(entry.panel.button).disabled = true;
    });
  }
  function initializationStep(p) {
    var d = p.detection || { framework: "other", name: "Configuración general" };
    var description = d.evidence ? esc(d.name) + " detectado · " + esc(d.evidence) : "Configuración general.";
    var options = [["angularjs", "AngularJS"], ["angular", "Angular"], ["react", "React"], ["other", "Configuración general"]];
    var choices = options.map(function (f) { return '<option value="' + f[0] + '"' + (f[0] === (p.framework || d.framework) ? " selected" : "") + ">" + esc(f[1]) + "</option>"; }).join("");
    return '<div class="card"><h2>Configuración inicial</h2><p class="mut">' + description + '</p>' +
      (p.hasCatalog ? '<p class="small">Catálogo y guías guardados en .chipchop.</p>' : '') +
      '<div class="row ws-settings-row"><label class="f">Framework<select id="fw">' + choices + '</select></label><button class="btn" id="init">' +
      (p.hasCatalog ? "Guardar framework" : "Confirmar configuración") + '</button><span class="small mut" role="status" id="frameworkStatus"></span></div></div>';
  }
  function runtimeEditor() {
    var panel = document.createElement("details");
    panel.id = "runtimeEditor";
    panel.className = "card runtime-editor";
    panel.innerHTML = '<summary>Configuración de ejecución</summary><div id="runtimeBody"></div>';
    var body = panel.querySelector("#runtimeBody"), mounted = false, loadingConfig = false;
    panel.addEventListener("toggle", function () { if (panel.open) loadSettings(); });
    function loadSettings() {
      if (mounted || loadingConfig) return;
      loadingConfig = true;
      body.innerHTML = loading("Leyendo la configuración…", "Cargamos los comandos y las versiones de Node guardados.");
      api("/api/project/runtime").then(function (config) {
        mountSettings(config); mounted = true;
      }).catch(function (error) {
        viewError(body, "No se pudo leer la configuración de ejecución", error, loadSettings);
      }).finally(function () { loadingConfig = false; });
    }
    function mountSettings(config) {
      body.innerHTML = '<p class="mut">Elige una configuración general o personaliza cómo se compila y se sirve una rama.</p>' +
        '<label class="f">Aplicar a<select name="runtimeRef"></select></label><div id="runtimeFields"></div>';
      var scope = body.querySelector("select"), fields = body.querySelector("#runtimeFields");
      var drafts = new Map(), ref = "";
      function populateRefs() {
        scope.replaceChildren(new Option("Todo el proyecto", ""));
        var known = Object.keys(config.branchOverrides);
        var refs = [...new Set([...(project.refs?.branches || []), branchPair?.base, branchPair?.head, ...known].filter(Boolean))].sort();
        refs.forEach(function (name) { scope.add(new Option(name + (known.includes(name) ? " · Personalizada" : ""), name)); });
        scope.value = ref;
      }
      function textField(name, title, value, placeholder) {
        return '<label class="f">' + esc(title) + '<input type="text" name="' + name + '" value="' + esc(value ?? "") + '" placeholder="' + esc(placeholder || "") + '"></label>';
      }
      function draw() {
        var override = ref && Object.hasOwn(config.branchOverrides, ref) ? config.branchOverrides[ref] : {};
        var draft = drafts.get(ref), build = draft ? draft.build : Object.assign({}, config.build, override.build);
        var serve = draft ? draft.serve : override.serve || config.serve;
        var useStatic = draft ? draft.useStatic : serve.staticDir !== undefined;
        var ownBuild = draft ? draft.ownBuild : !ref || !!override.build;
        var ownServe = draft ? draft.ownServe : !ref || !!override.serve;
        var automatic = draft ? draft.automatic : config.executionMode === "auto";
        fields.innerHTML = '<form class="runtime-form">' +
          (ref ? "" : '<label class="runtime-option"><input type="checkbox" name="automatic"' + (automatic ? " checked" : "") + '> Detectar compilación y servidor por rama</label>') +
          '<div class="runtime-part"><h3>Node y compilación</h3>' +
          (ref ? '<label class="runtime-option"><input type="checkbox" name="ownBuild"' + (ownBuild ? " checked" : "") + '> Personalizar Node y compilación</label>' : '') +
          '<fieldset data-runtime-build class="runtime-grid"><legend class="sr-only">Node y compilación</legend>' +
          textField("nodeVersion", "Versión de Node.js", build.nodeVersion, "Según .nvmrc o el entorno") +
          textField("cwd", "Carpeta de compilación", build.cwd, ".") +
          textField("install", "Comando de instalación", build.install, "Opcional, p. ej. npm ci") +
          textField("buildCommand", "Comando de compilación", build.command, "Opcional, p. ej. npm run build") + '</fieldset></div>' +
          '<div class="runtime-part" data-runtime-server><h3>Servidor de capturas</h3>' +
          (ref ? '<label class="runtime-option"><input type="checkbox" name="ownServe"' + (ownServe ? " checked" : "") + '> Personalizar el servidor</label>' : '') +
          '<fieldset data-runtime-serve class="runtime-grid"><legend class="sr-only">Servidor de capturas</legend><label class="f"><span id="runtimeServeLabel">Modo de servidor</span><select name="serveMode" aria-labelledby="runtimeServeLabel"><option value="command">Comando de arranque</option><option value="static"' + (useStatic ? " selected" : "") + '>Carpeta estática</option></select></label>' +
          textField("url", "URL de la aplicación", serve.url || "http://localhost:{port}", "http://localhost:{port}") +
          textField("serveCommand", "Comando de arranque", serve.command, "npm start -- --port {port}") +
          textField("staticDir", "Carpeta con la página inicial", serve.staticDir, "dist") +
          textField("readyPath", "Ruta de comprobación", serve.readyPath, "/") + '</fieldset></div>' +
          '<div class="row"><button class="btn p" type="submit">Guardar configuración</button><span class="small mut" role="status" data-runtime-status></span></div></form>';
        var form = fields.querySelector("form"), controls = form.elements;
        function synchronize() {
          var buildEnabled = !ref || controls.ownBuild.checked;
          var serveEnabled = !ref || controls.ownServe.checked;
          var staticMode = controls.serveMode.value === "static";
          form.querySelector("[data-runtime-build]").disabled = !buildEnabled;
          form.querySelector("[data-runtime-serve]").disabled = !serveEnabled;
          controls.serveCommand.closest("label").hidden = staticMode;
          controls.serveCommand.disabled = staticMode;
          controls.serveCommand.required = !staticMode;
          controls.staticDir.closest("label").hidden = !staticMode;
          controls.staticDir.disabled = !staticMode;
          controls.staticDir.required = staticMode;
          var hideAdvanced = !ref && controls.automatic.checked;
          ["cwd","install","buildCommand"].forEach(function (name) { controls[name].closest("label").hidden = hideAdvanced; });
          form.querySelector("[data-runtime-server]").hidden = hideAdvanced;
          form.querySelector("[data-runtime-serve]").disabled = !serveEnabled || hideAdvanced;
          controls.url.required = true;
        }
        function draftFromForm() {
          return {
            automatic: !ref && controls.automatic.checked, ownBuild: !ref || controls.ownBuild.checked, ownServe: !ref || controls.ownServe.checked, useStatic: controls.serveMode.value === "static",
            build: { nodeVersion: controls.nodeVersion.value.trim(), cwd: controls.cwd.value.trim(), install: controls.install.value.trim(), command: controls.buildCommand.value.trim() },
            serve: { timeoutMs: serve.timeoutMs, url: controls.url.value.trim(), command: controls.serveCommand.value.trim(), staticDir: controls.staticDir.value.trim(), readyPath: controls.readyPath.value.trim() }
          };
        }
        form.oninput = function () { drafts.set(ref, draftFromForm()); };
        form.onchange = synchronize;
        synchronize();
        form.onsubmit = function (event) {
          event.preventDefault();
          var value = draftFromForm(), button = form.querySelector("button"), status = form.querySelector("[data-runtime-status]");
          var nextServe = { url: value.serve.url, readyPath: value.serve.readyPath || "/", timeoutMs: value.serve.timeoutMs };
          if (value.useStatic) nextServe.staticDir = value.serve.staticDir;
          else nextServe.command = value.serve.command;
          value.build.cwd = value.build.cwd || ".";
          var nextBuild = value.ownBuild ? value.build : null;
          if (ref && nextBuild) {
            nextBuild = Object.fromEntries(Object.entries(nextBuild).filter(function (entry) {
              return entry[1] !== (config.build[entry[0]] || (entry[0] === "cwd" ? "." : ""));
            }));
            if (!Object.keys(nextBuild).length) nextBuild = null;
          }
          button.disabled = true; scope.disabled = true; status.textContent = "Guardando…";
          api("/api/project/runtime", "PUT", { ref: ref || undefined, executionMode: ref ? undefined : (value.automatic ? "auto" : "manual"), build: nextBuild, serve: value.ownServe ? nextServe : null })
            .then(function (saved) {
              config = saved; drafts.delete(ref); populateRefs(); draw();
              fields.querySelector("[data-runtime-status]").textContent = "Configuración guardada.";
              fields.querySelector("button").focus();
            }, function (error) { status.textContent = error.message; })
            .finally(function () { button.disabled = false; scope.disabled = false; });
        };
      }
      populateRefs();
      scope.onchange = function () { ref = scope.value; draw(); };
      draw();
    }
    return panel;
  }
  var environmentCheck, planRequest = 0;
  function generationSummary() {
    var counts = project.counts || {}, generated = counts.states > 1 || counts.mocks > 0;
    var selected = ai && ai.stages && ai.stages.discover;
    var label = selected ? selected.provider + (selected.model ? " · " + selected.model : "") : "tu IA";
    var problems = aiInfo && ai && ai.stages ? ChipAi.problems(ai.stages, aiInfo) : [];
    var status = problems.length ? badge("Revisar la IA", "wa") : project.hasCatalog
      ? (generated ? badge(counts.states + " estados · " + counts.mocks + " mocks", "ok") : badge("Pendiente"))
      : badge("Falta el paso 1", "wa");
    return { label: label, status: status, generated: generated };
  }
  function refreshGenerationSummary() {
    if (!$("generation-description")) return;
    var summary = generationSummary();
    $("generation-description").textContent = summary.label;
    $("generation-status").innerHTML = summary.status;
    loadPlan($("genPlan"));
  }
  function renderProject() {
    var c = $("proyecto"), p = project, k = p.counts || {};
    var runtime = $("runtimeEditor");
    $("app").textContent = p.projectName;
    $("app").parentElement.title = p.appDir;
    var summary = generationSummary();
    var s2 = step(2, "Generar con IA", '<span id="generation-description">' + esc(summary.label) + '</span> lee el código y escribe estados, flujos y mocks.', '<span id="generation-status">' + summary.status + '</span>', '<button class="btn p" id="gen"' + (p.hasCatalog ? "" : " disabled") + ">" + (summary.generated ? "Volver a generar" : "Generar con IA") + "</button>" + (summary.generated && !k.mocks ? '<button class="btn" id="review-mocks">Revisar mocks</button>' : ""));
    var s3 = step(3, "Validar capturas", "Detecta cómo arrancar cada rama y comprueba las capturas en el navegador.", '<span id="valst"></span>', '<button class="btn" id="val">' + (p.hasCatalog ? "Validar" : "Preparar y validar") + "</button>");
    c.innerHTML = '<div><h1>Preparar la app</h1><p class="sub">Elige las ramas del informe, prepara el catálogo y comprueba sus capturas.</p></div>' +
      '<div class="card"><h2>Ramas del informe</h2><div class="row">' + branchCombo("project-base", "base", "Rama base") + branchCombo("project-head", "head", "Rama a comparar") + '</div></div>' + s2 + s3 +
      '<div id="genPlan" class="small mut" style="margin:4px 0 10px" aria-live="polite">Preparando el plan de generación…</div><div id="genRun" hidden></div><div id="validation-run" hidden></div><div id="validation-result" hidden></div>';
    $("projectSettings").innerHTML = '<div><h1>Configuración del proyecto</h1><p class="sub">Ajustes generales para los espacios de trabajo.</p></div>' +
      initializationStep(p) + (p.hasCatalog ? '<div id="runtimeSlot"></div>' : '') +
      '<div class="card"><h2>Entorno</h2><div id="env">' + loading("Comprobando el entorno…", "Buscamos los programas que usa el proyecto.") + '</div></div>';
    if ($("runtimeSlot")) $("runtimeSlot").replaceWith(runtime || runtimeEditor());
    bindBranchCombos(c);
    renderValidation();
    if ($("init")) $("init").onclick = function () {
      var button = this;
      busy(button, function () {
        var saving = p.hasCatalog, framework = $("fw").value;
        $("frameworkStatus").textContent = "Guardando…";
        return api(saving ? "/api/project/runtime" : "/api/init", saving ? "PUT" : "POST", { framework: framework })
          .then(load).then(function () { $("frameworkStatus").textContent = "Configuración guardada."; });
      });
    };
    loadPlan($("genPlan"));
    function generate(button, onlyMocks) {
      busy(button, function () {
        var pair = { base: branchPair.base, head: branchPair.head };
        if (!pair.base || !pair.head) return notify("Selecciona las dos ramas antes de generar el catálogo.");
        return authorizeExecution("Chip Chop ejecutará el proveedor de IA configurado y podrá modificar el catálogo. Si los comandos del proyecto siguen siendo los mismos, validará automáticamente las capturas. " + buildNotice, pair).then(function (approved) {
          if (!approved) return;
          validation = null;
          renderValidation();
          var lines = [], host = $("genRun"), rn = window.ChipRun.start({ host: host, title: onlyMocks ? "Revisar mocks" : !p.hasCatalog ? "Preparar y validar" : "Generar con IA" });
          return job("/api/ai/run", { authorizeExecution: true, allowAiRuntime: true, initialize: !p.hasCatalog, ...(onlyMocks ? { stages: ["mocks"], force: true } : {}), validateAfter: pair, extra: (onlyMocks ? "Revisa las llamadas de login y de datos que están respaldadas por el código, incluidos los clientes con URL dinámica. " : "") + "Genera un catálogo compartido para comparar estas dos referencias Git: " + JSON.stringify(pair) + ". Trabaja sobre el árbol de trabajo actual (no puedes ejecutar git). Usa solo estados que se puedan capturar en ambas referencias; no inventes pantallas, flujos de login ni llamadas que no estén en el código." }, function (l) { lines.push(l); rn.push(l); }, rn).then(function (r) {
            rn.finish(r.status, r.result, r.finishedAt);
            return load().then(function () {
              rn.attach($("genRun"));
              if (r.status === "cancelled") return;
              if (r.status === "failed" && !r.result) {
                if (/model|modelo/i.test(lines.join("\n")) && /(not found|invalid|unknown|unsupported|does not exist|not available|no existe|no disponible)/i.test(lines.join("\n"))) return needAiConfig([{ stage: "IA", message: "la herramienta rechazó el modelo elegido" }]);
                return notify("La generación con IA ha fallado. Revisa el registro de debajo para ver el motivo.", "La generación falló");
              }
              if (r.result.validationNeedsApproval) return dialog({ title: "Revisa los comandos del proyecto", message: "La IA cambió la configuración de compilación o arranque. Revisa .chipchop/config.yaml y pulsa Validar capturas para autorizar los nuevos comandos." });
              if (r.result.problems) return needAiConfig(r.result.problems);
              if (!r.result.ok) return dialog({ kind: "er", title: "El catálogo tiene errores", message: "Corrige los errores para poder comprobar las capturas.", detail: r.result.issues });
              var next = project.jobs.find(function (j) { return j.title === "validate" && j.startedAt >= r.finishedAt; });
              if (next) return restoreTask(next).done;
            });
          }, function (e) { if (e.code === "ai-config") return needAiConfig(e.problems || []); throw e; });
        });
      });
    }
    $("gen").onclick = function () { generate(this, false); };
    if ($("review-mocks")) $("review-mocks").onclick = function () { generate(this, true); };
    $("val").onclick = function () {
      if (!p.hasCatalog) return generate(this, false);
      busy(this, function () { return validatePair({ base: branchPair.base, head: branchPair.head }); });
    };
    renderEnvironment($("env"));
  }
  function loadPlan(plan) {
    var request = ++planRequest;
    api("/api/ai/plan").then(function (pl) {
      if (!plan.isConnected || request !== planRequest) return;
      var run = pl.stages.filter(function (x) { return x.willRun; }), skip = pl.stages.filter(function (x) { return !x.willRun; });
      plan.innerHTML = "Qué hará: el código analiza <b>" + pl.scan.routes + " ruta(s), " + pl.scan.modals + " modal(es) y " + pl.scan.endpoints + " llamada(s) de red</b> sin gastar IA" + (pl.scan.unresolved ? " (" + pl.scan.unresolved + " sin resolver)" : "") + ". La IA " + (run.length ? "ejecutará " + run.map(function (x) { return esc(x.stage) + (x.model ? " (" + esc(x.model) + ")" : ""); }).join(", ") : "no tiene nada que hacer") + (skip.length ? "; omite " + skip.map(function (x) { return esc(x.stage); }).join(", ") : "") + ". Como máximo " + pl.maxInvocations + " llamada(s)" + (pl.limits.maxRunAiCredits ? " y " + pl.limits.maxRunAiCredits + " AI credits" : "") + "." + pl.warnings.map(function (w) { return '<br><span style="color:var(--er)">⚠ ' + esc(w) + "</span>"; }).join("");
    }, function () { if (request === planRequest) plan.textContent = "No se pudo preparar el plan de generación."; });
  }
  function renderEnvironment(host) {
    if (!environmentCheck) environmentCheck = api("/api/doctor").catch(function (error) { environmentCheck = null; throw error; });
    environmentCheck.then(function (cs) {
      host.innerHTML = cs.map(function (x) { return '<div class="kv"><span>' + esc(x.name) + '</span><span>' + esc(tr(x.detail)) + " " + (x.ok ? badge("OK", "ok") : badge(x.required ? "Falta" : "No encontrado", x.required ? "er" : "wa")) + "</span></div>"; }).join("");
    }, function (error) { viewError(host, "No se pudo comprobar el entorno", error, function () {
      host.innerHTML = loading("Comprobando el entorno…", "Buscamos los programas que usa el proyecto.");
      renderEnvironment(host);
    }); });
  }

  // ---------- IA ----------
  // Modal de «Probar esta etapa»: cuenta qué se hace, muestra que está trabajando y enseña el resultado y el comando.
  function runTest(title, v) {
    var prev = document.activeElement, back = document.createElement("div"), closed = false, t0 = Date.now();
    back.className = "modal-back";
    var model = v.model ? esc(v.model) : "el predeterminado de la herramienta";
    back.innerHTML = '<div class="modal wa" role="dialog" aria-modal="true" aria-labelledby="tt"><div class="modal-h"><span class="modal-i" aria-hidden="true"><span class="spin"></span></span><h2 id="tt">Probando «' + esc(title) + '»</h2></div><div class="modal-b" id="tb"></div><div class="modal-f"><button class="btn" id="tclose">Cerrar</button></div></div>';
    document.body.appendChild(back);
    var box = back.querySelector("#tb"), head = back.querySelector(".modal"), icon = back.querySelector(".modal-i");
    box.innerHTML = '<p style="margin:0 0 10px">Voy a comprobar que <b>' + esc(v.provider) + '</b> arranca, que has iniciado sesión y que acepta el modelo <b>' + model + '</b>.</p>' +
      '<ol class="steps-mini"><li>Localizo el programa en tu equipo.</li><li>Le envío una petición mínima: «responde exactamente <code>chip-chop-ok</code>». Sin permiso para ejecutar comandos ni escribir archivos.</li><li>Compruebo que la respuesta es la esperada.</li></ol>' +
      '<div class="bar ind" style="margin:12px 0 6px"><i></i></div><div class="small mut" id="telapsed">Esperando respuesta… 0 s</div>';
    var tick = setInterval(function () { var e = back.querySelector("#telapsed"); if (e) e.textContent = "Esperando respuesta… " + Math.round((Date.now() - t0) / 1000) + " s"; }, 500);
    function close() { closed = true; clearInterval(tick); document.removeEventListener("keydown", key, true); back.remove(); if (prev && prev.focus) prev.focus(); }
    function key(e) { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } }
    document.addEventListener("keydown", key, true);
    back.querySelector("#tclose").onclick = close; back.querySelector("#tclose").focus();
    return api("/api/ai/test", "POST", { provider: v.provider, model: v.model, authorizeExecution: true }).then(function (t) {
      if (closed) return t;
      clearInterval(tick);
      head.className = "modal " + (t.ok ? "ok" : "er"); icon.innerHTML = t.ok ? "✓" : "!"; back.querySelector("h2").textContent = t.ok ? "«" + title + "» funciona" : "«" + title + "» no funciona";
      var cmd = (t.foundAt || t.command) + " " + t.args.join(" ");
      box.innerHTML = '<p style="margin:0 0 10px">' + (t.ok ? "<b>" + esc(v.provider) + "</b> respondió correctamente en " + (t.ms / 1000).toFixed(1) + " s." : "No se obtuvo la respuesta esperada (" + (t.ms / 1000).toFixed(1) + " s" + (t.exitCode != null ? ", código de salida " + t.exitCode : "") + ").") + "</p>" + (t.usage ? '<p class="small mut" style="margin:-4px 0 10px">Consumo de la prueba: ' + esc(window.ChipRun.usageText(t.usage)) + "</p>" : "") +
        (t.ok ? "" : '<p class="small" style="margin:0 0 8px">' + (t.modelRejected ? "<b>La herramienta funciona</b> (con su modelo por defecto sí responde), pero <b>rechaza el modelo «" + esc(t.model) + "»</b>: no existe con ese nombre o tu plan no lo tiene habilitado. Elige otro de la lista o déjalo en «Predeterminado»." : t.foundAt ? "El programa se encontró, pero falló al responder: revisa que hayas iniciado sesión (ejecútalo una vez en una terminal) y que el modelo exista." : "No se encontró el programa «" + esc(t.command) + "». Instálalo o indica su ruta en ai.yaml.") + "</p>") +
        (!t.ok && t.stderr ? '<div class="small mut">Lo que dijo el programa (el motivo)</div><pre class="log" style="margin-bottom:10px">' + esc(t.stderr) + "</pre>" : "") + '<div class="small mut">Respuesta</div><pre class="log">' + esc(t.output || "(vacía)") + '</pre><details style="margin-top:10px"><summary class="small mut" style="cursor:pointer">Qué se ejecutó</summary><pre class="log" style="margin-top:6px">' + esc(cmd) + '\n\nPetición: ' + esc(t.prompt) + '</pre></details>';
      var f = back.querySelector(".modal-f"); f.innerHTML = (t.ok ? "" : '<button class="btn" id="tagain">Reintentar</button>') + '<button class="btn p" id="tclose2">Cerrar</button>';
      back.querySelector("#tclose2").onclick = close; back.querySelector("#tclose2").focus();
      if (!t.ok) back.querySelector("#tagain").onclick = function () { close(); runTest(title, v); };
      return t;
    }, function (e) { if (!closed) { close(); notify(e, "No se pudo probar"); } });
  }
  var iaLoading;
  function renderIa() {
    var panel = $("ia");
    if (iaLoading || $("aiEd")) return;
    panel.innerHTML = '<div><h1>Configuración de IA</h1></div><div class="card" id="aiStart">' +
      loading("Leyendo la configuración del proyecto…", "Cargamos el proveedor y el modelo guardados para cada etapa.") + "</div>";
    iaLoading = (ai ? Promise.resolve(ai) : api("/api/ai")).then(mountIa).catch(function (e) {
      var host = $("aiStart");
      if (host) viewError(host, "No se pudo leer la configuración de IA", e, renderIa);
      else {
        panel.innerHTML = '<div><h1>Configuración de IA</h1></div><div id="aiStart"></div>';
        viewError($("aiStart"), "No se pudo abrir la configuración de IA", e, renderIa);
      }
    }).finally(function () { iaLoading = null; });
  }
  function mountIa(cfg) {
    ai = cfg;
    var info = Object.fromEntries(Object.entries(cfg.providers).map(function (p) {
      return [p[0], { type: p[1].type, pending: true, models: { options: [] } }];
    }));
    var ex = function (s) { return '<div class="row"><button class="btn" aria-label="Probar ' + esc(STAGES.find(function (stage) { return stage[0] === s; })[1].toLowerCase()) + '" data-test="' + s + '">Probar</button><span role="status" data-res="' + s + '"></span></div><div class="small mut ai-use" data-use="' + s + '" hidden></div>'; };
    $("ia").innerHTML = '<div class="row"><div class="grow"><h1>Configuración de IA</h1><p class="sub">Elige el proveedor y el modelo de cada etapa. Los cambios se guardan automáticamente.</p></div><button class="btn" id="refreshAi">Actualizar modelos</button></div>' +
      '<div id="aiDetection"></div><div id="aiEd"></div>' +
      '<details class="card ai-settings"><summary>Límites de consumo</summary><div class="ai-limits"><label class="f">Reintentos de reparación<input type="number" id="maxr" min="0" max="10" value="' + cfg.settings.maxRepairs + '"></label><label class="f">Pasos por etapa (Claude)<input type="number" id="maxt" min="1" max="200" value="' + (cfg.settings.maxTurns || 30) + '"></label><label class="f">Créditos por etapa (Copilot)<input type="number" id="maxc" min="0" value="' + (cfg.settings.maxAiCredits || 0) + '"></label><label class="f">Créditos por generación<input type="number" id="maxrun" min="0" value="' + (cfg.settings.maxRunAiCredits || 0) + '"></label></div><p class="mut small">Usa 0 para quitar un tope de créditos. Más opciones en <code>.chipchop/ai.yaml</code>.</p></details><div class="card" id="aiUse" hidden></div>';
    var root = $("aiEd"), refresh = $("refreshAi"), detection = $("aiDetection"), refreshRequested = false;
    var opts = {
      stages: STAGES, cfg: cfg, info: info, extra: ex,
      refresh: function () { return api("/api/ai/info" + (refreshRequested ? "?refresh=1" : "")); },
      save: function (stages) {
        var settings = Object.assign({}, cfg.settings, {
          maxRepairs: Number($("maxr").value), maxTurns: Number($("maxt").value) || 30,
          maxAiCredits: Number($("maxc").value) || 0, maxRunAiCredits: Number($("maxrun").value) || 0
        });
        return api("/api/ai", "PUT", { providers: cfg.providers, stages: stages, settings: settings }).then(function () {
          ai = Object.assign({}, cfg, { stages: stages, settings: settings });
          refreshGenerationSummary();
        });
      }
    };
    root.innerHTML = ChipAi.rows(opts);
    var ed = ChipAi.bind(root, opts);
    ["maxr", "maxt", "maxc", "maxrun"].forEach(function (id) { $(id).onchange = ed.changed; });
    function refreshModels(force) {
      refreshRequested = force;
      refresh.disabled = true;
      detection.className = "card";
      detection.innerHTML = loading("Comprobando proveedores y modelos…", "Consultamos las herramientas instaladas. Ya puedes ver y editar tu configuración.");
      ed.rescan().then(function () {
        aiInfo = info;
        detection.className = "";
        detection.innerHTML = "";
        refreshGenerationSummary();
        var environment = $("env");
        if (force && environment) {
          environmentCheck = null;
          environment.innerHTML = loading("Comprobando el entorno…", "Buscamos los programas que usa el proyecto.");
          renderEnvironment(environment);
        }
      }, function (e) {
        detection.className = "";
        viewError(detection, "No se pudo actualizar la lista de modelos", e, function () { refreshModels(true); });
      }).finally(function () { refresh.disabled = false; });
    }
    refresh.onclick = function () { refreshModels(true); };
    refreshModels(false);
    api("/api/ai/usage").then(function (u) {
      (u.stages || []).forEach(function (st) {
        var el = root.querySelector('[data-use="' + st.stage + '"]'); if (!el || !st.last) return;
        el.hidden = false;
        var d = new Date(st.last.at);
        el.innerHTML = "<b>Última ejecución</b> (" + esc(st.last.provider + (st.last.model ? " / " + st.last.model : "")) + ", " + d.toLocaleDateString() + " " + d.toLocaleTimeString().slice(0, 5) + ", " + Math.round(st.last.ms / 1000) + " s): " + esc(window.ChipRun.usageText(st.last.usage)) + (st.runs > 1 ? "<br><b>Acumulado</b> en " + st.runs + " ejecuciones: " + esc(window.ChipRun.usageText(st.total)) : "");
      });
      if (u.total && (u.stages || []).length) { var box = $("aiUse"); box.hidden = false; box.innerHTML = "<h2>Lo que ha gastado la IA en esta app</h2><div>" + esc(window.ChipRun.usageText(u.total)) + '</div><p class="mut small" style="margin:6px 0 0">Los números salen de lo que informa cada herramienta tras cada ejecución. Claude Code da un coste <b>equivalente</b> en dólares (con suscripción no se cobra por token: cuenta contra tus límites); Copilot da AI credits y premium requests; Codex solo tokens. Si una herramienta no informa algo, no se estima.</p>'; }
    }, function () {});
    root.querySelectorAll("[data-test]").forEach(function (b) {
      b.onclick = function () {
        var s = b.dataset.test, row = root.querySelector('.ai-stage[data-stage="' + s + '"]'), res = root.querySelector('[data-res="' + s + '"]');
        b.disabled = true;
        var selection = ChipAi.read(row);
        authorizeExecution("Chip Chop ejecutará el proveedor configurado para enviar una petición de prueba.").then(function (approved) {
          if (!approved) return;
          res.textContent = "Probando…";
          return runTest(row.dataset.title || s, selection).then(function (t) {
            var current = ChipAi.read(row);
            if (current.provider !== selection.provider || current.model !== selection.model) { res.textContent = ""; return; }
            res.innerHTML = t ? (t.ok ? badge("Funciona", "ok") : badge("Falla", "er")) : badge("Prueba interrumpida", "wa");
          });
        }).finally(function () { b.disabled = false; });
      };
    });
    root.addEventListener("chip-ai-change", function (event) {
      var res = event.target.querySelector("[data-res]");
      if (res) res.textContent = "";
    });
  }

  // ---------- Comparar ----------
  var CH = [["identical", "Idénticos", "ok"], ["visualOnly", "Solo visual", "in"], ["structural", "Estructural", "wa"], ["added", "Añadidos", "in"], ["removed", "Eliminados", ""], ["failed", "Fallidos", "er"]];
  // Desplegable con buscador para ramas/etiquetas (filtra al escribir, flechas + Intro, y admite escribir una referencia que no esté en la lista).
  function refCombo(root, refs) {
    var inp = root.querySelector("input[type=hidden]"), tr = root.querySelector(".md-trigger"), menu = root.querySelector(".md-menu"), q = root.querySelector(".md-search"), ul = root.querySelector(".md-list"), foot = root.querySelector(".md-foot"), act = 0, shown = [];
    function label() { tr.firstChild.textContent = inp.value || "Elige una rama"; }
    function close() { menu.hidden = true; tr.setAttribute("aria-expanded", "false"); }
    function pick(v) { setBranch(root.dataset.side, v); close(); tr.focus(); }
    function draw() {
      var t = q.value.trim().toLowerCase();
      shown = refs.filter(function (r) { return !t || r.toLowerCase().indexOf(t) >= 0; });
      var custom = q.value.trim() && refs.indexOf(q.value.trim()) < 0 ? q.value.trim() : "";
      if (act >= shown.length + (custom ? 1 : 0)) act = 0;
      ul.innerHTML = shown.map(function (r, i) { return '<li role="option" class="md-it' + (r === inp.value ? " on" : "") + (i === act ? " act" : "") + '" data-i="' + i + '"><b>' + esc(r) + "</b></li>"; }).join("") +
        (custom ? '<li role="option" class="md-it md-custom' + (act === shown.length ? " act" : "") + '" data-c="1"><b>Usar «' + esc(custom) + "»</b></li>" : "") +
        (!shown.length && !custom ? '<li class="md-none small mut">Sin resultados</li>' : "");
      foot.textContent = shown.length + " de " + refs.length;
      var a = ul.querySelector(".act"); if (a && a.scrollIntoView) a.scrollIntoView({ block: "nearest" });
    }
    function open() { menu.hidden = false; tr.setAttribute("aria-expanded", "true"); q.value = ""; act = Math.max(0, refs.indexOf(inp.value)); draw(); q.focus(); }
    tr.onclick = function () { menu.hidden ? open() : close(); };
    q.oninput = function () { act = 0; draw(); };
    q.onkeydown = function (e) {
      var n = shown.length + (q.value.trim() && refs.indexOf(q.value.trim()) < 0 ? 1 : 0);
      if (e.key === "ArrowDown") { e.preventDefault(); act = n ? (act + 1) % n : 0; draw(); }
      else if (e.key === "ArrowUp") { e.preventDefault(); act = n ? (act + n - 1) % n : 0; draw(); }
      else if (e.key === "Enter") { e.preventDefault(); if (act < shown.length) pick(shown[act]); else if (q.value.trim()) pick(q.value.trim()); }
      else if (e.key === "Escape") { e.preventDefault(); close(); tr.focus(); }
    };
    ul.onmousedown = function (e) { var li = e.target.closest("li.md-it"); if (!li) return; e.preventDefault(); pick(li.getAttribute("data-c") ? q.value.trim() : shown[+li.getAttribute("data-i")]); };
    label();
  }
  function branchCombo(id, side, label) {
    return '<div class="f"><span>' + label + '</span><div class="mdsel combo" data-side="' + side + '" data-for="' + id + '"><input type="hidden" id="' + id + '" value="' + esc(branchPair[side]) + '"><button type="button" class="md-trigger" aria-haspopup="listbox" aria-expanded="false" aria-label="' + label + '"><span></span><span aria-hidden="true">▾</span></button><div class="md-menu" hidden><input type="text" class="md-search" placeholder="Buscar rama o etiqueta…" aria-label="Buscar ' + label.toLowerCase() + '" autocomplete="off" spellcheck="false"><ul class="md-list" role="listbox"></ul><div class="md-foot small mut"></div></div></div></div>';
  }
  function bindBranchCombos(panel) {
    var refs = project.refs ? project.refs.branches.concat(project.refs.tags) : [];
    panel.querySelectorAll(".combo").forEach(function (c) { refCombo(c, refs); });
  }
  document.addEventListener("click", function (e) {
    document.querySelectorAll(".combo .md-menu:not([hidden])").forEach(function (menu) {
      var root = menu.parentNode;
      if (!root.contains(e.target)) {
        menu.hidden = true;
        root.querySelector(".md-trigger").setAttribute("aria-expanded", "false");
      }
    });
  });
  function renderCompare() {
    $("comparar").innerHTML = '<div><h1>Comparar dos ramas</h1><p class="sub">Se compila cada rama aparte; tu carpeta de trabajo no se toca.</p></div>' +
      '<div class="card"><div class="row" style="align-items:flex-end">' + branchCombo("base", "base", "Base") + branchCombo("head", "head", "Cabeza") + '' +
      '<div class="f"><span>Modo</span><div class="seg" role="radiogroup" aria-label="Modo"><label><input type="radio" name="mode" value="restyle" checked><span>Restyle</span></label><label><input type="radio" name="mode" value="flow-audit"><span>Auditar flujos</span></label></div></div><span class="grow"></span><button class="btn p" id="cmp">Comparar</button></div>' +
      '<p class="small mut" style="margin:12px 0 0">Restyle: solo pueden cambiar los píxeles. Auditar flujos: se esperan pantallas nuevas.</p><label class="small"><input type="checkbox" id="allow-incompatible"> Permitir capturas incompatibles. El informe incluirá las diferencias en las condiciones de captura.</label><div id="compare-validation" style="margin-top:8px"></div></div>' +
      '<div id="cmpRun" hidden></div><div id="result"></div>';
    bindBranchCombos($("comparar"));
    renderValidation();
    if (!project.hasCatalog) $("result").innerHTML = '<div class="banner wa"><strong>Primero prepara la app</strong><span class="grow">Falta la carpeta .chipchop (pestaña Proyecto).</span></div>';
    $("cmp").onclick = function () {
      var base = $("base").value, head = $("head").value, mode = document.querySelector('input[name="mode"]:checked').value;
      if (!base || !head) return notify("Selecciona las dos ramas que quieres comparar.");
      $("result").innerHTML = "";
      var allowIncompatible = $("allow-incompatible").checked;
      busy(this, function () {
        return authorizeExecution(buildNotice, { base: base, head: head }).then(function (approved) {
          if (!approved) return;
          var host = $("cmpRun"), rn = window.ChipRun.start({ host: host, title: "Comparar " + base + " con " + head, plain: true });
          return job("/api/compare", { base: base, head: head, mode: mode, catalog: project.hasCatalog ? "cwd" : "auto", authorizeExecution: true, allowAiRuntime: true, allowIncompatible: allowIncompatible }, rn.push, rn).then(function (r) {
            rn.finish(r.status, r.result, r.finishedAt);
            if (r.status === "cancelled") return;
            if (r.status !== "done") { $("result").innerHTML = '<div class="banner er"><strong>No se pudo comparar.</strong><span class="grow">Abre «Ver detalle» arriba: dice qué falló.</span></div>'; return; }
            lastCompare = r.result; showResult(r.result);
          }, function (error) { rn.finish("failed"); throw error; });
        });
      });
    };
  }
  function showResult(r) {
    var chips = CH.map(function (c) { return '<div class="chip"><b>' + (r.summary[c[0]] || 0) + "</b>" + badge(c[1], c[2]) + "</div>"; }).join("");
    var warnings = r.compatibilityWarnings || [];
    var status = r.reasons.length ? "No pasa" : warnings.length ? "Comparación con advertencias" : "Pasa.";
    var detail = r.reasons.length ? r.reasons.join(" · ") : warnings.length ? "Revisa las condiciones antes de interpretar el informe." : "Sin cambios que bloqueen en este modo.";
    $("result").innerHTML = (warnings.length ? '<div class="banner wa"><b>Capturas incompatibles</b><span>' + warnings.map(esc).join(" ") + '</span></div>' : "") + '<div class="chips">' + chips + '</div><div class="banner ' + (status === "Pasa." ? "" : "wa") + '" style="margin-top:20px"><strong>' + esc(status) + '</strong><span class="grow">' + esc(detail) + '</span><button class="btn p" id="open">Abrir informe</button></div>';
    $("open").onclick = function () { window.open("/reports/" + encodeURIComponent(r.dir) + "/report.html", "_blank"); };
  }

  // ---------- Informes ----------
  var reportsLoading;
  function renderReports() {
    var panel = $("informes");
    if (reportsLoading) return;
    panel.innerHTML = '<div><h1>Informes</h1><p class="sub">Los últimos primero. Se guardan dentro de .chipchop/reports de tu app.</p></div><div id="reportList">' +
      '<div class="card">' + loading("Buscando informes…", "Leemos las comparaciones guardadas en el proyecto.") + "</div></div>";
    reportsLoading = api("/api/reports").then(function (list) {
      var body = list.length ? list.map(function (r) {
        var s = r.summary, bs = [];
        if (s.structural) bs.push(badge(s.structural + " estructural", "wa"));
        if (s.visualOnly) bs.push(badge(s.visualOnly + " solo visual", "in"));
        if (s.added) bs.push(badge(s.added + " añadidos", "in"));
        if (s.removed) bs.push(badge(s.removed + " eliminados"));
        if (s.failed) bs.push(badge(s.failed + " fallidos", "er"));
        bs.push(badge(s.identical + " idénticos", "ok"));
        var commits = r.baseCommit && r.headCommit ? " · " + esc(r.baseCommit.slice(0, 7)) + " → " + esc(r.headCommit.slice(0, 7)) : "";
        return '<div class="card"><div class="row"><div class="grow"><b style="font-size:16px">' + esc(r.base) + " → " + esc(r.head) + '</b><div class="mut small">' + esc(new Date(r.generatedAt).toLocaleString()) + " · " + (r.mode === "restyle" ? "Restyle" : "Auditar flujos") + commits + '</div></div><div class="row" style="gap:6px">' + bs.join("") + '</div><a class="btn" style="display:inline-flex;align-items:center;text-decoration:none" href="/reports/' + encodeURIComponent(r.dir) + '/report.html" target="_blank" rel="noopener">Abrir</a></div></div>';
      }).join("") : '<div class="card mut">Aún no hay informes. Haz una comparación y aparecerá aquí.</div>';
      $("reportList").innerHTML = body;
    }, function (error) { viewError($("reportList"), "No se pudieron cargar los informes", error, renderReports); })
      .finally(function () { reportsLoading = null; });
  }

  // ---------- Actualizar ----------
  function renderUpdate() {
    var el = $("actualizar");
    el.innerHTML = '<div><h1>Actualizaciones</h1><p class="sub">chip-chop lee las versiones publicadas en GitHub.</p></div><div class="card" id="upcard">' + loading("Buscando actualizaciones…", "Consultamos las versiones disponibles para tu canal.") + '</div><div class="card"><h2>Canal</h2><label class="radio"><input type="radio" name="canal" value="stable"><span><b>Solo estables</b><br><span class="mut small">Solo versiones finales. Ignora las candidatas (rc).</span></span></label><label class="radio"><input type="radio" name="canal" value="latest"><span><b>Últimas</b><br><span class="mut small">Siempre la más reciente, sea candidata (rc) o final. La final gana a sus candidatas.</span></span></label></div><div id="upprog"></div>';
    el.querySelectorAll('input[name="canal"]').forEach(function (r) { r.onchange = function () { api("/api/update/channel", "POST", { channel: r.value }).then(fill); }; });
    fill();
    function fill() {
      var card = el.querySelector("#upcard");
      card.innerHTML = loading("Buscando actualizaciones…", "Consultamos las versiones disponibles para tu canal.");
      return checkUpdate().then(function (u) {
        if (!card.isConnected) return;
        var rd = el.querySelector('input[value="' + (u.channel || "stable") + '"]'); if (rd) rd.checked = true;
        var info = u.error ? '<div class="banner er"><strong>No se pudo comprobar.</strong><span class="grow">' + esc(u.error) + "</span></div>" :
          u.available ? '<div class="small mut">Al actualizar se descarga el paquete de tu sistema y se instala encima. Después hay que reiniciar chip-chop (en la app de escritorio se reinicia sola).' + (u.note ? " <b>" + esc(u.note) + "</b>" : "") + ' <a href="' + esc(u.url) + '" target="_blank" rel="noopener">Ver cambios en GitHub</a></div>' : '<div class="small mut">Estás al día.</div>';
        card.innerHTML = '<div class="row"><div class="grow"><div class="small mut">Instalada</div><b style="font-size:24px">' + esc(u.current || project.version) + '</b></div><div class="grow"><div class="small mut">Disponible en tu canal</div><b style="font-size:24px">' + (u.latest ? esc(u.latest) + " " + (u.available ? badge(u.prerelease ? "Candidata" : "Versión final", u.prerelease ? "wa" : "ok") : badge("Al día", "ok")) : "—") + '</b></div><button class="btn" id="chk">Buscar ahora</button><button class="btn p" id="upd"' + (u.available && !u.note ? "" : " disabled") + '>Actualizar</button></div><div style="margin-top:16px">' + info + "</div>";
        $("chk").onclick = function () { busy(this, function () { return Promise.resolve(fill()); }); };
        $("upd").onclick = function () { var btn = this; btn.disabled = true; $("chk").disabled = true; runUpdate().then(function () { btn.disabled = false; $("chk").disabled = false; return fill(); }); };
      });
    }
  }

  var workspacePanel = window.ChipWorkspaces($("espacios"), {
    api: api, watch: watchJob, loading: loading, viewError: viewError, notify: notify, escape: esc, show: show,
    project: function () { return project; },
    branches: function () { return branchPair || {}; },
    reloadProject: load,
    authorize: function (space, regenerate) {
      return authorizeExecution((regenerate ? "La IA revisará estados, flujos y mocks. " : "Si falta el catálogo, Chip Chop lo preparará con la IA. ") + buildNotice, space);
    }
  });
  window.addEventListener("focus", function () { if (!$("espacios").hidden) workspacePanel.refresh(); });

  var explorer = window.ChipV2($("explorar"), { api: api, watch: watchJob, dialog: dialog, notify: notify, escape: esc, badge: badge });
  function openExplorer() {
    if (project.engine !== "v2") return;
    document.querySelector('[data-tab="explorar"]').hidden = false;
    explorer.mount(project);
    if (!$("espacios").hidden) show("explorar");
  }

  // ---------- start ----------
  function load() {
    return api("/api/project").then(function (p) {
      project = p;
      var refs = p.refs ? p.refs.branches.concat(p.refs.tags) : [];
      var saved = p.branchPair || {};
      if (!branchPair) branchPair = { base: saved.base || refs[0] || "", head: saved.head || refs[1] || refs[0] || "" };
      return api("/api/ai").then(function (c) { ai = c; }, function () {});
    }).then(function () { renderProject(); renderCompare(); renderBanner(); attachTaskViews(); });
  }
  ["espacios", "proyecto", "comparar"].forEach(function (id) {
    $(id).innerHTML = '<div class="card">' + loading("Abriendo el proyecto…", "Leemos las ramas y la configuración guardada.") + "</div>";
  });
  load().then(function () { openExplorer(); (project.jobs || []).forEach(function (task) { restoreTask(task); }); if (!$("espacios").hidden) workspacePanel.refresh(); return checkUpdate(); }).catch(function (e) { ["espacios", "proyecto", "comparar"].forEach(function (id) {
      $(id).innerHTML = '<div class="banner er" role="alert"><strong>No se pudo abrir el proyecto.</strong><span class="grow">' + esc(e.message) + "</span></div>";
    }); });
})();
