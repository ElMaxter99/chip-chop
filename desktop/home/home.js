(function () {
  "use strict";
  var api = window.chipchop;
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); };
  var badge = function (t, k) { return '<span class="badge ' + (k || "") + '">' + esc(t) + "</span>"; };
  var STAGES = [["discover", "Descubrir", "Rutas y modales → estados"], ["flows", "Flujos", "Recorridos del usuario"], ["mocks", "Mocks", "Respuestas del backend con tipos"], ["repair", "Reparar", "Corrige errores de validación"]];
  var TR = [["needs >= 22", "hace falta 22 o superior"], ["not found on PATH (only needed if a stage uses it)", "no encontrado (solo hace falta si una etapa lo usa)"], ["not found on PATH", "no encontrado"], ["not installed. Run: npx playwright install chromium", "no instalado"]];
  var tr = function (s) { TR.forEach(function (p) { s = s.replace(p[0], p[1]); }); return s; };
  var TABS = ["proyectos", "ia", "ajustes"];
  var initialTab = new URLSearchParams(location.search).get("tab");
  var updPush = null, S = null, tab = TABS.includes(initialTab) ? initialTab : "proyectos", chromiumLog = "", updLog = "", updInfo = null, installingChromium = false, chromiumFailed = false, autoTried = false;

  // ---------- diálogos y progreso (comunes) ----------
  function dialog(o) {
    return new Promise(function (resolve) {
      var prev = document.activeElement, back = document.createElement("div"), kind = o.kind || "wa";
      var btns = o.buttons || [{ label: "Entendido", primary: true, value: true }];
      back.className = "modal-back";
      back.innerHTML = '<div class="modal ' + kind + '" role="alertdialog" aria-modal="true" aria-labelledby="mt" aria-describedby="mb"><div class="modal-h"><span class="modal-i" aria-hidden="true">' + (kind === "ok" ? "✓" : "!") + '</span><h2 id="mt">' + esc(o.title || "") + '</h2></div><div class="modal-b" id="mb">' + esc(o.message || "") + (o.detail ? '<div class="modal-d">' + esc(o.detail) + "</div>" : "") + '</div><div class="modal-f">' + btns.map(function (b, i) { return '<button class="btn' + (b.primary ? " p" : "") + '" data-i="' + i + '">' + esc(b.label) + "</button>"; }).join("") + "</div></div>";
      document.body.appendChild(back);
      var all = back.querySelectorAll("button"), first = o.cancelByDefault ? all[0] : back.querySelector(".p") || all[0];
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
  // Traduce los errores técnicos más típicos a algo que se entienda.
  function friendly(m) {
    m = String(m || "").replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
    if (/another job is still running|otra tarea/i.test(m)) return "Ya hay otra tarea en marcha (captura, comparación, IA o actualización). Espera a que termine y vuelve a intentarlo.";
    if (/fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|network/i.test(m)) return "No hay conexión con GitHub. Comprueba tu red o el proxy y vuelve a intentarlo.";
    return m;
  }
  function notify(e, title) { return dialog({ kind: "er", title: title || "No se ha podido completar", message: friendly(e && e.message ? e.message : e) }); }
  function fail(e) { return notify(e); }
  function ago(ts) { if (!ts) return "nunca"; var m = Math.round((Date.now() - ts) / 60000); if (m < 1) return "ahora mismo"; if (m < 60) return "hace " + m + " min"; var h = Math.round(m / 60); if (h < 24) return "hace " + h + " h"; return "hace " + Math.round(h / 24) + " d"; }

  api.onLog(function (line) {
    if (line.indexOf("chromium:") === 0) { chromiumLog = line.slice(9); var el = $("chromiumLog"); if (el) el.textContent = chromiumLog; }
    else if (updPush) updPush(line);
  });

  function loadScript(href) { return window.ChipUpdate || !href ? Promise.resolve() : new Promise(function (ok) { var s = document.createElement("script"); s.src = href; s.onload = s.onerror = function () { ok(); }; document.head.appendChild(s); }); }
  function loadEditor(href) { return window.ChipAi || !href ? Promise.resolve() : new Promise(function (ok) { var s = document.createElement("script"); s.src = href; s.onload = s.onerror = function () { ok(); }; document.head.appendChild(s); }); }
  var cssReady, systemChecks, aiInfo, aiRequest, aiFailed = false;
  function loadCss(href) {
    return cssReady || (cssReady = new Promise(function (resolve) {
      var link = document.createElement("link");
      link.id = "css"; link.rel = "stylesheet"; link.href = href;
      link.onload = link.onerror = resolve;
      document.head.appendChild(link);
    }));
  }
  function applyAiInfo(info) {
    S.ai.info = info;
    S.ai.problems = window.ChipAi ? ChipAi.problems(S.ai.stages, info) : [];
  }
  function load() {
    window.__boot?.("Cargando tus proyectos…", "Leemos los proyectos guardados y comprobamos si Chromium está instalado.");
    return api.invoke("home:state").then(function (state) {
      window.__boot?.("Preparando Inicio…", "Estamos aplicando el diseño y mostrando tus proyectos.");
      return Promise.all([loadCss(state.cssHref), loadEditor(state.aiEditorHref)]).then(function () {
        S = state;
        $("brandLogo").src = state.logoHref;
        S.checks = systemChecks || state.checks || [];
        if (state.ai.info) aiInfo = state.ai.info; // las capturas de documentación aportan datos detectados
        if (aiInfo && !S.ai.error) applyAiInfo(aiInfo);
        render();
        document.body.style.visibility = "visible";
        window.__bootDone?.();
        if (!systemChecks) refreshSystemChecks();
      });
    });
  }
  function refreshSystemChecks() {
    systemChecks = S.checks;
    api.invoke("home:systemChecks").then(function (checks) {
      if (!Array.isArray(checks)) return;
      systemChecks = checks;
      S.checks = systemChecks;
      updateWarnings();
      if ($("systemChecks")) $("systemChecks").innerHTML = renderSystemChecks();
    }, function () {
      if ($("systemChecks")) $("systemChecks").textContent = "No se pudo comprobar el estado del sistema.";
    });
  }
  function requestAi(refresh) {
    if (aiRequest) return aiRequest;
    aiFailed = false;
    aiRequest = api.invoke("home:aiInfo", refresh).then(function (result) {
      aiInfo = result.info;
      applyAiInfo(aiInfo);
      updateWarnings();
      return result;
    }).finally(function () { aiRequest = null; });
    return aiRequest;
  }
  function ensureAi() {
    if (S.ai.error || aiInfo || aiRequest || aiFailed) return;
    function updateAiPanel() {
      if (!S.setupDone) renderSetup();
      else renderAi();
    }
    requestAi(false).then(updateAiPanel, function () { aiFailed = true; updateAiPanel(); });
  }
  function aiDetectionStatus() {
    return aiFailed
      ? '<p role="status">No se pudo completar la comprobación de IA. <button class="btn" id="retryAi">Reintentar</button></p>'
      : '<div class="view-loading" role="status"><span class="chop-loading" aria-hidden="true"></span><div><b>Comprobando proveedores y modelos…</b><div class="small mut">Consultamos las herramientas instaladas. Puedes seguir usando Inicio.</div></div></div>';
  }
  function bindAiRetry(renderPanel) {
    if ($("retryAi")) $("retryAi").onclick = function () {
      aiFailed = false;
      renderPanel();
      ensureAi();
    };
  }
  function updateWarnings() {
    document.querySelectorAll("[data-home-warnings]").forEach(function (el) { el.innerHTML = warnings(); });
  }

  $("cc-home").onclick = function () { if (S && S.setupDone) show("proyectos"); };
  function show(t, focus) {
    tab = t;
    document.querySelectorAll("#tabs [role=tab]").forEach(function (b) { var on = b.dataset.tab === t; b.classList.toggle("on", on); b.setAttribute("aria-selected", on ? "true" : "false"); b.tabIndex = on ? 0 : -1; if (on && focus) b.focus(); });
    document.querySelectorAll(".tab").forEach(function (x) { x.hidden = x.id !== t; });
    if (S && t === "ia") ensureAi();
  }
  document.addEventListener("click", function (e) { var t = e.target.closest("[data-tab]"); if (t) { if (t.tagName === "A") e.preventDefault(); show(t.dataset.tab); } });
  // Pestañas con teclado (patrón WAI-ARIA): flechas, Inicio y Fin cambian de pestaña; Tab sale de la lista.
  $("tabs").addEventListener("keydown", function (e) {
    var i = TABS.indexOf(tab), n = e.key === "ArrowRight" ? (i + 1) % TABS.length : e.key === "ArrowLeft" ? (i + TABS.length - 1) % TABS.length : e.key === "Home" ? 0 : e.key === "End" ? TABS.length - 1 : -1;
    if (n < 0) return;
    e.preventDefault(); show(TABS[n], true);
  });

  // ---------- avisos: git y herramientas de IA ----------
  var GIT_HOWTO = {
    darwin: "En macOS: ejecuta <code>xcode-select --install</code> en la Terminal, o <code>brew install git</code> si usas Homebrew.",
    win32: "En Windows: ejecuta <code>winget install --id Git.Git -e</code> en PowerShell, o descarga el instalador de git-scm.com/download/win.",
    linux: "En Linux: <code>sudo apt install git</code> (Debian/Ubuntu), <code>sudo dnf install git</code> (Fedora) o <code>sudo pacman -S git</code> (Arch)."
  };
  function check(pred) { return (S.checks || []).filter(pred)[0]; }
  function warnings() {
    var out = [], git = check(function (c) { return c.name === "git"; });
    if (git && !git.ok) out.push('<div class="banner er" role="status"><div class="grow"><b>Falta git</b><div class="small">Chip Chop lo necesita para sacar cada versión de tu app (ramas, etiquetas) sin tocar tu carpeta de trabajo. ' + (GIT_HOWTO[S.os] || GIT_HOWTO.linux) + " Después cierra y vuelve a abrir Chip Chop.</div></div></div>");
    var badModel = (S.ai.problems || []).filter(function (p) { return /modelo/.test(p.message); });
    if (badModel.length) out.push('<div class="banner er" role="status"><div class="grow"><b>Hay que revisar la configuración de IA</b><div class="small">' + badModel.map(function (p) { return esc(p.stage) + ": " + esc(p.message); }).join("; ") + '. Hasta que lo cambies, la IA no se usará. <a href="#" data-tab="ia">Ir a IA</a></div></div></div>');
    if (!S.ai.error) {
      var tools = S.ai.info || {};
      var okName = {}; Object.keys(tools).forEach(function (name) { if (tools[name].found) okName[name] = 1; });
      var used = {}; STAGES.forEach(function (st) { var cur = S.ai.stages[st[0]]; if (cur) used[cur.provider] = 1; });
      var missing = Object.keys(used).filter(function (n) { return !okName[n]; });
      var anyOk = Object.keys(okName).length > 0;
      if (Object.keys(tools).length && missing.length) {
        out.push('<div class="banner ' + (anyOk ? "wa" : "er") + '" role="status"><div class="grow"><b>' + (anyOk ? "Alguna etapa usa una herramienta de IA que no está instalada" : "Falta Claude Code, GitHub Copilot u OpenAI Codex") + '</b><div class="small">' + (anyOk
          ? "Las etapas por defecto usan <code>" + esc(missing.join(", ")) + "</code>. Cambia el proveedor en la pestaña <a href=\"#\" data-tab=\"ia\">IA</a> o instala la que falta."
          : "La etapa por defecto usa <code>" + esc(missing.join(", ")) + "</code> y no se encuentra en tu PATH. Instala Claude Code (<code>" + (S.os === "win32" ? "irm https://claude.ai/install.ps1 | iex" : "curl -fsSL https://claude.ai/install.sh | bash") + "</code>) o GitHub Copilot CLI (<code>" + (S.os === "win32" ? "winget install GitHub.Copilot" : "npm install -g @github/copilot") + "</code>) u OpenAI Codex (<code>npm install -g @openai/codex</code>), inicia sesión una vez en una terminal (<code>claude</code>, <code>copilot</code> o <code>codex login</code>) y reabre Chip Chop. Sin IA puedes seguir capturando y comparando, pero no generar el catálogo.") + "</div></div></div>");
      }
    }
    return out.join("");
  }

  // ---------- navegador de capturas ----------
  function renderBrowser() {
    var c = S.chromium, el = $("browser");
    if (c.installed) { el.innerHTML = ""; return; }
    if (installingChromium) {
      el.innerHTML = '<div class="banner"><div class="grow"><b><span class="spin"></span>Descargando el navegador de capturas…</b><div class="small mut">Chip Chop usa su propio Chromium para hacer las capturas de tu app, así no toca tu navegador. Se descarga una sola vez (unos 150 MB) y puede tardar un par de minutos. Mientras tanto puedes mirar la app; para abrir un proyecto espera a que termine.</div><pre class="log" id="chromiumLog" style="margin-top:8px;max-height:60px">' + esc(chromiumLog) + "</pre></div></div>";
    } else {
      el.innerHTML = '<div class="banner ' + (chromiumFailed ? "er" : "wa") + '"><div class="grow"><b>' + (chromiumFailed ? "No se pudo descargar el navegador de capturas" : "Falta el navegador de capturas") + '</b><div class="small">Chip Chop necesita su propio Chromium (unos 150 MB, una sola vez). ' + (chromiumFailed ? "Comprueba la conexión y reintenta. " : "") + '</div></div><button class="btn p" id="dlChromium">' + (chromiumFailed ? "Reintentar" : "Descargar ahora") + "</button></div>";
      $("dlChromium").onclick = startChromium;
    }
  }
  function startChromium() {
    installingChromium = true; chromiumFailed = false; chromiumLog = "Preparando la descarga…"; render();
    api.invoke("home:installChromium").then(function (ok) { installingChromium = false; chromiumFailed = !ok; return load(); }, function (e) { installingChromium = false; chromiumFailed = true; load(); fail(e); });
  }

  // ---------- proyectos ----------
  var RESULT = { identical: ["idéntico", "ok"], changes: ["cambios", "wa"], failed: ["fallos", "er"] };
  function fmtDate(ts) { try { return new Date(ts).toLocaleString("es-ES", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }); } catch (e) { return ""; } }
  function reportLine(p) {
    if (!p.exists || !p.initialized) return "";
    var r = p.lastReport;
    if (!r) return '<div class="small mut">Aún sin informes: abre el proyecto y compara dos ramas.</div>';
    var res = RESULT[r.result] || ["", ""];
    return '<div class="small"><b>Último informe:</b> ' + esc(r.base) + " → " + esc(r.head) + " · " + esc(fmtDate(r.generatedAt)) + " · " + badge(res[0], res[1]) + " · " + r.states + (r.states === 1 ? " estado" : " estados") + (r.mode === "flow-audit" ? " · auditoría de flujos" : "") + "</div>";
  }
  function steps() {
    var t = [["Añade la carpeta de tu app", "Debe ser un repositorio git (AngularJS, Angular, React…)."], ["Inicializa y genera el catálogo con IA", "Chip Chop crea <code>.chipchop/</code> y Claude o Copilot leen tu código y escriben la lista de pantallas y estados."], ["Captura y compara dos ramas", "Elige dos ramas (por ejemplo develop y desarrollo-1) y obtén un informe con las diferencias."]];
    return '<div class="empty"><b>Empieza en tres pasos</b><ol class="steps">' + t.map(function (x, i) { return '<li><span class="num" aria-hidden="true">' + (i + 1) + '</span><span><b>' + x[0] + '</b><br><span class="mut small">' + x[1] + "</span></span></li>"; }).join("") + "</ol></div>";
  }
  var taskPoll;
  var taskLabels = { ai: "Generación con IA", validate: "Validación de capturas", capture: "Captura", compare: "Comparación", update: "Actualización" };
  function taskStatus(task) {
    if (!task) return "";
    var running = task.status === "running", done = task.status === "done";
    return (running ? '<span class="spin" aria-hidden="true"></span>' : "") + '<b>' + esc(taskLabels[task.title] || task.title) + '</b> · ' +
      (running ? (task.cancelling ? "Cancelando…" : "En curso") : done ? "Terminada" : task.status === "cancelled" ? "Cancelada" : "No se completó") + (running && task.lastLine ? '<div class="mut project-task-detail">' + esc(task.lastLine) + "</div>" : "");
  }
  function pollTasks() {
    clearTimeout(taskPoll);
    if (!S.projects.some(function (p) { return p.task && p.task.status === "running"; })) return;
    taskPoll = setTimeout(function () {
      api.invoke("home:tasks").then(function (entries) {
        (entries || []).forEach(function (entry) {
          var i = S.projects.findIndex(function (p) { return p.path === entry.path; });
          if (i < 0) return;
          S.projects[i].task = entry.task;
          var node = document.querySelector('[data-task="' + i + '"]');
          if (node) {
            var status = taskStatus(entry.task);
            if (node.dataset.status !== status) {
              node.innerHTML = status;
              node.dataset.status = status;
            }
          }
        });
      }).finally(pollTasks).catch(function () {});
    }, 1200);
  }
  function renderProjects() {
    var blocked = !S.chromium.installed;
    var list = S.projects.map(function (p, i) {
      var n = esc(p.name), canOpen = !(blocked || !p.exists);
      var act = '<button class="btn p" data-open="' + i + '" aria-label="Abrir ' + n + '"' + (canOpen ? "" : " disabled") + ">Abrir</button>" +
        (p.exists && p.initialized && p.lastReport ? '<button class="btn" data-reports="' + i + '" aria-label="Ver informes de ' + n + '"' + (canOpen ? "" : " disabled") + ">Ver informes</button>" : "") +
        (p.exists && !p.initialized ? '<button class="btn" data-init="' + i + '"' + (canOpen ? "" : " disabled") + ' aria-describedby="init-' + i + '" aria-label="Configurar ' + n + '">Configurar</button>' : "") +
        '<button class="btn ghost" data-rm="' + i + '" aria-label="Eliminar ' + n + ' de Chip Chop">Eliminar proyecto…</button>';
      var help = p.exists && !p.initialized ? '<div class="small mut" id="init-' + i + '">Abre el proyecto para confirmar la configuración inicial.</div>' : "";
      var progress = '<div class="small project-task" data-task="' + i + '" aria-live="polite">' + taskStatus(p.task) + "</div>";
      return '<div class="proj" role="listitem"><span class="proj-icon" aria-hidden="true"><span class="folder-icon"></span></span><div class="grow"><div class="nm"><span>' + n + "</span>" + (!p.exists ? badge("no encontrada", "er") : p.initialized ? badge("configurado", "ok") : badge("sin inicializar", "wa")) + '</div><div class="pt" title="' + esc(p.path) + '">' + esc(p.path) + '</div><div class="small mut">Abierto ' + ago(p.lastOpened) + "</div>" + reportLine(p) + help + progress + '</div><div class="acts">' + act + "</div></div>";
    }).join("");
    $("proyectos").innerHTML = '<div class="hero"><img src="' + esc(S.logoHref) + '" alt=""><div><h1>Tus proyectos</h1><p class="sub">Cada proyecto es la carpeta de una app web que quieres auditar (AngularJS, Angular, React…). Chip Chop captura todos sus estados en dos versiones de git y los compara.</p></div></div>' +
      '<div class="stack" data-home-warnings>' + warnings() + "</div>" +
      '<div class="card">' + (list ? '<div class="project-list" role="list" aria-label="Proyectos">' + list + "</div>" : steps()) +
      '<div class="row" style="margin-top:16px"><button class="btn p" id="add"' + (blocked ? " disabled" : "") + ">Añadir proyecto…</button>" + (blocked ? '<span class="small mut">Disponible cuando termine la descarga del navegador.</span>' : "") + "</div></div>";
    $("add").onclick = function () { api.invoke("home:addProject").catch(fail); };
    document.querySelectorAll("[data-open],[data-init],[data-reports]").forEach(function (b) { b.onclick = function () {
      var reports = b.dataset.reports !== undefined;
      var p = S.projects[+(b.dataset.open ?? b.dataset.init ?? b.dataset.reports)];
      var original = b.textContent;
      b.disabled = true;
      b.innerHTML = '<span class="spin" aria-hidden="true"></span>' + (reports ? "Abriendo informes…" : "Abriendo proyecto…");
      b.setAttribute("aria-label", b.textContent + " " + p.name);
      api.invoke(reports ? "home:openReports" : "home:openProject", p.path).catch(fail).finally(function () {
        b.disabled = false; b.textContent = original; b.setAttribute("aria-label", original + " " + p.name);
      });
    }; });
    document.querySelectorAll("[data-rm]").forEach(function (b) { b.onclick = function () {
      var project = S.projects[+b.dataset.rm];
      dialog({
        kind: "er", title: "¿Eliminar «" + project.name + "» de Chip Chop?", cancelByDefault: true,
        message: "Se eliminarán la carpeta .chipchop, el catálogo, las capturas, los informes y los espacios de trabajo de este proyecto. Se conserva la carpeta del proyecto con su código y su historial de Git.",
        detail: project.path,
        buttons: [{ label: "Cancelar", value: false }, { label: "Eliminar proyecto", value: true, primary: true }],
      }).then(function (confirmed) {
        if (!confirmed) return;
        var row = b.closest(".proj");
        row.querySelectorAll("button").forEach(function (button) { button.disabled = true; });
        b.textContent = "Eliminando…";
        return api.invoke("home:removeProject", project.path, true).then(load, function (error) {
          renderProjects();
          fail(error);
        });
      });
    }; });
    pollTasks();
  }

  // ---------- IA ----------
  // Lista de herramientas detectadas (se repinta cuando una búsqueda trae datos nuevos).
  function toolsHtml(info) {
    return Object.keys(info).map(function (n) { var i = info[n]; return '<div class="kv"><span>' + esc(n) + ' <span class="small mut">(' + esc(i.command) + ")</span></span><span>" + badge(i.found ? "instalada" : "no encontrada", i.found ? "ok" : "wa") + ' <span class="small mut">' + esc(i.found ? (i.version || "") + " · " + i.found.path : "no está en el PATH ni en las carpetas habituales de instalación") + "</span></span></div>"; }).join("") || '<span class="mut">Ninguna.</span>';
  }
  // Editor de IA con autoguardado: lo usan la pestaña IA y la configuración inicial.
  function mountAiEditor(host, toolsHost) {
    var info = S.ai.info || {};
    if (!window.ChipAi) { host.innerHTML = '<div class="banner er">No se pudo cargar el editor de IA. Cierra y vuelve a abrir Chip Chop.</div>'; return; }
    var opts = {
      stages: STAGES, cfg: { providers: S.ai.providers, stages: S.ai.stages }, info: info,
      refresh: function () { return requestAi(true).then(function (r) { S.ai.info = r.info; S.ai.problems = r.problems; if (onAiSaved) onAiSaved(); if (toolsHost) toolsHost.innerHTML = toolsHtml(r.info); return r; }); },
      onProblems: function (list) { S.ai.problems = list; if (onAiSaved) onAiSaved(); },
      save: function (stages) { return api.invoke("home:saveAi", stages).then(function () { S.ai.stages = stages; S.ai.problems = ChipAi.problems(stages, S.ai.info || {}); if (onAiSaved) onAiSaved(); }); }
    };
    host.innerHTML = ChipAi.rows(opts);
    return ChipAi.bind(host, opts);
  }
  var onAiSaved = null;
  function renderAi() {
    if (S.ai.error) {
      $("ia").innerHTML = '<div><h1>Inteligencia artificial</h1></div><div class="banner er" role="alert" data-ai-error><div class="grow"><b>No se puede leer la configuración de IA</b><div class="small">El archivo <code>' + esc(S.ai.globalPath) + '</code> tiene un error y Chip Chop no puede mostrarlo ni guardarlo:</div><pre class="log" style="margin-top:8px">' + esc(S.ai.error) + '</pre><div class="small" style="margin-top:8px">Corrígelo con un editor de texto (es YAML: cuida las sangrías y los dos puntos) o bórralo para volver a los valores por defecto, y pulsa Recargar.</div></div><button class="btn p" id="reloadAi">Recargar</button></div>';
      $("reloadAi").onclick = function () { load().catch(fail); };
      return;
    }
    var info = S.ai.info || {};
    $("ia").innerHTML = '<div data-home-warnings>' + warnings() + '</div><div><h1>Inteligencia artificial</h1><p class="sub">Chip Chop no trae IA propia: usa la herramienta de línea de comandos que ya tengas (Claude Code, GitHub Copilot u OpenAI Codex) para leer el código de tu app y escribir su catálogo de estados. Estos valores son los de partida para todos los proyectos; cada proyecto puede cambiarlos en su pestaña IA. Lo que cambies se guarda solo.</p></div>' +
      '<div class="card"><h2>Herramientas detectadas</h2><div id="aiTools">' + (S.ai.info ? toolsHtml(info) : aiDetectionStatus()) + '</div></div>' +
      '<div class="row"><h2 class="grow">Modelos por etapa</h2>' + (S.ai.info ? '<button class="btn" id="homeRefreshModels">Actualizar modelos</button>' : '') + '</div><div id="aiEd"></div>' +
      '<p class="small mut" style="margin:0">Configuración global en <code>' + esc(S.ai.globalPath) + "</code>.</p>";
    onAiSaved = null;
    if (S.ai.info) {
      var editor = mountAiEditor($("aiEd"), $("aiTools")), button = $("homeRefreshModels");
      if (editor) button.onclick = function () {
        button.disabled = true; $("aiTools").innerHTML = aiDetectionStatus();
        editor.rescan().catch(function (e) {
          $("aiTools").innerHTML = toolsHtml(S.ai.info);
          notify(e, "No se pudo actualizar la lista de modelos");
        }).finally(function () { button.disabled = false; });
      };
    }
    else bindAiRetry(renderAi);
  }

  // ---------- ajustes ----------
  function renderSystemChecks() {
    if (!S.checks.length) return '<p role="status">Comprobando Node.js y Git…</p>';
    return S.checks.filter(function (c) { return c.name.indexOf("ai:") !== 0; }).map(function (c) {
      return '<div class="kv"><span>' + esc(c.name) + "</span><span>" + badge(c.ok ? "ok" : "falta", c.ok ? "ok" : "er") + ' <span class="small mut">' + esc(tr(c.detail)) + "</span></span></div>";
    }).join("");
  }
  function renderSettings() {
    var info = updInfo;
    var upd = info ? (info.error ? '<div class="banner er">No se pudo consultar: ' + esc(info.error) + "</div>" : info.available ? '<div class="banner"><div class="grow"><b>Hay una versión nueva: ' + esc(info.latest) + "</b>" + (info.prerelease ? " " + badge("candidata", "wa") : "") + '<div class="small">' + (S.updateMode !== "manual" ? (S.updateMode === "package" ? "Se descarga, te pide la contraseña de administrador para instalarla y la app se reinicia sola." : "Se descarga e instala sola y la app se reinicia.") : "En este sistema se abre la página de descargas para instalarla a mano.") + '</div></div><button class="btn p" id="doUpd">' + (S.updateMode !== "manual" ? "Actualizar ahora" : "Abrir descargas") + "</button></div>" : '<div class="banner">Estás al día (' + esc(info.current) + ").</div>") : "";
    $("ajustes").innerHTML = '<div><h1>Ajustes</h1><p class="sub">Versión, actualizaciones y estado del sistema.</p></div><div data-home-warnings>' + warnings() + '</div>' +
      '<div class="card"><h2>Actualizaciones</h2><div class="kv"><span>Versión instalada</span><b>' + esc(S.version) + "</b></div>" +
      '<div role="radiogroup" aria-label="Canal de actualizaciones"><label class="radio"><input type="radio" name="canal" value="stable"' + (S.channel === "stable" ? " checked" : "") + '><span><b>Solo estables</b><br><span class="mut small">Solo versiones finales. Ignora las candidatas (rc).</span></span></label>' +
      '<label class="radio"><input type="radio" name="canal" value="latest"' + (S.channel === "latest" ? " checked" : "") + '><span><b>Últimas</b><br><span class="mut small">Siempre la más reciente, sea candidata (rc) o final.</span></span></label></div>' +
      '<div class="row" style="margin:12px 0"><button class="btn" id="chk">Buscar actualizaciones</button></div>' + upd + '</div>' +
      '<div class="card"><h2>Estado del sistema</h2><div id="systemChecks">' + renderSystemChecks() + '</div>'  + '<div class="kv"><span>Sistema</span><span class="mut">' + esc(S.platform) + "</span></div></div>" +
      '<div class="card"><h2>Acerca de</h2><p style="margin:0">Chip Chop captura cada estado de la interfaz de una app web en dos versiones de git y compara píxeles, árbol ARIA, peticiones, errores de consola y el grafo de flujos. <a href="#" id="docs">Documentación y versiones</a></p></div>';
    document.querySelectorAll("input[name=canal]").forEach(function (r) { r.onchange = function () { api.invoke("home:setChannel", r.value).then(function () { S.channel = r.value; updInfo = null; }); }; });
    $("chk").onclick = function () { var b = $("chk"); b.disabled = true; b.textContent = "Buscando…"; api.invoke("home:checkUpdate").then(function (i) { updInfo = i; renderSettings(); }, function (e) { updInfo = { error: e.message }; renderSettings(); }); };
    if ($("doUpd")) $("doUpd").onclick = function () {
      var b = $("doUpd"), c = $("chk");
      b.disabled = true; c.disabled = true;
      loadScript(S.updateModalHref).then(function () {
        return window.ChipUpdate.run(function (push) { updPush = push; return api.invoke("home:installUpdate"); });
      }).then(function () { updPush = null; b.disabled = false; c.disabled = false; }, function (e) { updPush = null; b.disabled = false; c.disabled = false; return notify(e, "No se ha podido actualizar"); });
    };
    $("docs").onclick = function (e) { e.preventDefault(); api.invoke("home:openExternal", "https://github.com/ElMaxter99/chip-chop"); };
  }

  // ---------- configuración inicial (primera vez) ----------
  function renderSetup() {
    document.body.classList.add("setup");
    var c = S.chromium, ai = S.ai;
    var chrom = c.installed ? badge("Listo", "ok") : installingChromium ? '<div><b><span class="spin"></span>Descargando el navegador de capturas…</b><div class="small mut">Chip Chop usa su propio Chromium para fotografiar tu app sin tocar tu navegador. Se descarga una sola vez (unos 150 MB) y puede tardar un par de minutos.</div><pre class="log" id="chromiumLog" style="margin-top:8px">' + esc(chromiumLog) + '</pre></div>' : chromiumFailed ? '<div class="banner er"><div class="grow"><b>No se pudo descargar el navegador</b><div class="small">Comprueba la conexión (o el proxy) y reintenta.</div></div><button class="btn p" id="dlChromium">Reintentar</button></div>' : badge("Preparando…", "wa");
    $("setup").innerHTML = '<div><h1>Vamos a dejarlo listo</h1><p class="sub">Dos cosas antes de empezar: el navegador con el que se hacen las capturas y la IA que preparará el catálogo de tu app. Solo se hace una vez; después puedes cambiarlo en Ajustes e IA.</p></div>' +
      '<div class="card"><div class="row"><span class="num">1</span><div class="grow"><b>Navegador de capturas</b></div></div><div style="margin-top:12px">' + chrom + '</div></div>' +
      '<div class="card"><div class="row"><span class="num">2</span><div class="grow"><b>Tu herramienta de IA</b><div class="small mut">Elige la que ya tengas (Claude Code, GitHub Copilot u OpenAI Codex) y el modelo de cada etapa. Se guarda solo.</div></div></div>' + (ai.error ? '<div class="banner er" style="margin-top:12px">El archivo ' + esc(ai.globalPath) + ' tiene un error: corrígelo y pulsa Recargar. <button class="btn" id="reloadSetup">Recargar</button></div>' : '<div data-home-warnings>' + warnings() + '</div>' + (ai.info ? presetHtml() + '<div id="aiTools" style="margin:12px 0">' + toolsHtml(ai.info) + '</div><div id="aiEd"></div>' : aiDetectionStatus())) + '</div>' +
      '<div id="setupFoot" class="row"></div>';
    if ($("dlChromium")) $("dlChromium").onclick = startChromium;
    if ($("reloadSetup")) $("reloadSetup").onclick = function () { load().catch(fail); };
    onAiSaved = footSetup;
    if (ai.info) { mountAiEditor($("aiEd"), $("aiTools")); bindPreset(); autoPreset(); }
    else bindAiRetry(renderSetup);
    footSetup();
  }
  // «Configuración básica»: una herramienta para las 4 etapas con sus modelos recomendados.
  var presetTried = false, PROV_ORDER = ["claude", "copilot", "codex"];
  function presetHtml() {
    var info = S.ai.info || {}, names = Object.keys(S.ai.providers);
    return '<div class="card" style="background:var(--bg);margin:12px 0"><b>Configuración básica</b><div class="small mut" style="margin:2px 0 10px">Usa una sola herramienta en las cuatro etapas (descubrir, flujos, mocks y reparar) con los modelos recomendados. Luego puedes afinar cada etapa aquí debajo.</div><div class="row">' +
      names.map(function (n) { var ok = info[n] && info[n].found; return '<button class="btn" data-preset="' + esc(n) + '"' + (ok ? "" : ' disabled title="No está instalada"') + ">Usar " + esc(n) + (ok ? "" : " (no instalada)") + "</button>"; }).join("") + "</div></div>";
  }
  function bindPreset() { document.querySelectorAll("[data-preset]").forEach(function (b) { b.onclick = function () { applyPreset(b.dataset.preset, false); }; }); }
  function applyPreset(name, auto) {
    var stages = ChipAi.preset(name, S.ai.info || {}, STAGES.map(function (s) { return s[0]; }));
    return api.invoke("home:saveAi", stages).then(function () {
      S.ai.stages = stages; S.ai.problems = ChipAi.problems(stages, S.ai.info || {}); renderSetup();
      ChipAi.toast(auto ? "He configurado la IA con " + name + ": puedes cambiarlo abajo" : "IA configurada con " + name + " en las 4 etapas", "ok");
    }, fail);
  }
  // Si lo guardado no se puede usar (p. ej. Claude por defecto y no está instalado) pero hay otra herramienta, se deja ya configurada.
  function autoPreset() {
    if (presetTried || !window.ChipAi) return; presetTried = true;
    var info = S.ai.info || {};
    if (!(S.ai.problems || []).length) return;
    var pick = PROV_ORDER.filter(function (n) { return info[n] && info[n].found; })[0];
    if (pick) applyPreset(pick, true);
  }
  function footSetup() {
    var f = $("setupFoot"); if (!f) return;
    var bad = (S.ai.problems || []).length, ready = S.chromium.installed && Boolean(S.ai.info) && !S.ai.error && !bad;
    f.innerHTML = '<span class="grow small mut">' + (!S.chromium.installed ? "Espera a que termine la descarga del navegador." : bad ? "Hay que dejar la IA bien configurada para continuar (o saltar este paso)." : !S.ai.info ? "Puedes empezar y configurar la IA más tarde." : "Todo listo.") + '</span><button class="btn" id="skipAi">Configurar la IA más tarde</button><button class="btn p" id="finish"' + (ready ? "" : " disabled") + '>Empezar</button>';
    $("finish").onclick = finishSetup; $("skipAi").onclick = finishSetup;
    $("skipAi").disabled = !S.chromium.installed;
  }
  function finishSetup() { api.invoke("home:finishSetup").then(function () { S.setupDone = true; document.body.classList.remove("setup"); onAiSaved = null; render(); ChipAi.toast("¡Listo! Ya puedes añadir tu primer proyecto", "ok"); }, fail); }
  function render() {
    $("ver").textContent = "v" + S.version;
    if (!S.setupDone) { renderSetup(); ensureAi(); if (!S.smoke && !S.chromium.installed && !installingChromium && !chromiumFailed && !autoTried) { autoTried = true; startChromium(); } return; }
    document.body.classList.remove("setup");
    renderBrowser(); renderProjects(); renderAi(); renderSettings(); show(tab);
    if (!S.smoke && !S.chromium.installed && !installingChromium && !chromiumFailed && !autoTried) { autoTried = true; startChromium(); }
  }
  // Arrastrar una carpeta sobre la ventana la añade y la abre.
  var dragDepth = 0;
  function dropHint(on) { document.body.classList.toggle("dropping", on); }
  window.addEventListener("dragenter", function (e) { e.preventDefault(); dragDepth++; dropHint(true); });
  window.addEventListener("dragleave", function () { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) dropHint(false); });
  window.addEventListener("dragover", function (e) { e.preventDefault(); });
  window.addEventListener("drop", function (e) {
    e.preventDefault(); dragDepth = 0; dropHint(false);
    var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    var p = f && api.pathForFile(f);
    if (p) api.invoke("home:dropProject", p).catch(fail);
  });
  load().catch(function (error) {
    document.body.style.visibility = "visible";
    window.__bootDone?.();
    fail(error);
  });
})();
