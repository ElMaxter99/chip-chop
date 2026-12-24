// Chip Chop · proceso principal de Electron. Abre siempre la pantalla de Inicio (proyectos, IA, ajustes y
// actualizaciones); al abrir un proyecto arranca la app local de chip-chop (la misma que `chip-chop ui`) dentro de este
// proceso y la muestra en la misma ventana. Sin Node ni terminal.
import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, screen, shell } from "electron";
import electronUpdater from "electron-updater";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RELEASES_URL, feedForVersion, updateMode } from "./update-logic.mjs";
import { installLinuxPackage, linuxPackageKind } from "./pkg-update.mjs";

const { autoUpdater } = electronUpdater;
const here = path.dirname(fileURLToPath(import.meta.url));
const coreDir = process.env.CHIPCHOP_CORE || (app.isPackaged ? path.join(process.resourcesPath, "core") : path.join(here, "..", "packages", "core"));
const requireCore = createRequire(path.join(coreDir, "package.json"));
const statePath = () => path.join(app.getPath("userData"), "state.json");
const homeUrls = new Map([
  ["chipchop-home://go", "proyectos"],
  ["chipchop-home://ia", "ia"],
  ["chipchop-home://ajustes", "ajustes"],
]);

const SMOKE = process.env.CHIPCHOP_SMOKE === "1";
if (SMOKE) app.setPath("userData", mkdtempSync(path.join(tmpdir(), "cc-smoke-data-"))); // la prueba automática no toca el estado real

if (!app.requestSingleInstanceLock()) app.quit();

let win = null;
let ui = null;
const projectServers = new Map();
const removingProjects = new Set();
let core = null;
let installingChromium = false;
let runningJobs = 0;
let userPath = Promise.resolve();

// ───────── Ventana: recordar tamaño y posición ─────────
function restoredBounds() {
  const b = readState().window;
  const def = { width: 1280, height: 860 };
  if (!b || !Number.isFinite(b.width) || !Number.isFinite(b.height)) return def;
  const out = { width: Math.max(900, b.width), height: Math.max(600, b.height) };
  if (Number.isFinite(b.x) && Number.isFinite(b.y)) {
    // solo se restaura la posición si sigue cayendo dentro de alguna pantalla (por si se desconectó un monitor)
    const visible = screen.getAllDisplays().some((d) => b.x >= d.bounds.x - 50 && b.y >= d.bounds.y - 50 && b.x < d.bounds.x + d.bounds.width - 100 && b.y < d.bounds.y + d.bounds.height - 100);
    if (visible) Object.assign(out, { x: b.x, y: b.y });
  }
  return { ...out, maximized: Boolean(b.maximized) };
}
let saveTimer = null;
function saveWindowState() {
  if (!win || win.isDestroyed()) return;
  const maximized = win.isMaximized();
  const b = maximized ? readState().window ?? win.getNormalBounds() : win.getNormalBounds();
  writeState({ window: { x: b.x, y: b.y, width: b.width, height: b.height, maximized } });
}
const saveWindowSoon = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveWindowState, 400);
};

// ───────── Avisos del sistema al terminar un trabajo largo ─────────
const JOB_NAMES = { validate: "La validación de capturas", capture: "La captura", compare: "La comparación", ai: "La generación con IA" };
function onJob({ title, state }) {
  if (state === "start") return void runningJobs++;
  runningJobs = Math.max(0, runningJobs - 1);
  const name = JOB_NAMES[title];
  if (state === "cancelled" || !name || !Notification.isSupported() || (win && !win.isDestroyed() && win.isFocused())) return;
  const n = new Notification({ title: state === "done" ? `${name} ha terminado` : `${name} ha fallado`, body: state === "done" ? "Vuelve a Chip Chop para ver el resultado." : "Abre Chip Chop para ver el error.", silent: false });
  n.on("click", () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  n.show();
}

// ───────── Abrir una carpeta desde la línea de comandos o arrastrándola ─────────
const isDir = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};
function folderFromArgs(argv, cwd) {
  const args = argv.slice(app.isPackaged ? 1 : 2).filter((a) => a && !a.startsWith("-"));
  for (const a of args) {
    const p = path.resolve(cwd || process.cwd(), a);
    if (isDir(p)) return p;
  }
  return null;
}
async function openFolder(dir) {
  try {
    await openProject(dir);
  } catch (e) {
    dialog.showErrorBox("No se pudo abrir la carpeta", String(e?.message || e));
  }
}

// ───────── Estado guardado (lista de proyectos) ─────────
const readState = () => {
  try {
    return JSON.parse(readFileSync(statePath(), "utf8"));
  } catch {
    return {};
  }
};
const writeState = (s) => {
  mkdirSync(path.dirname(statePath()), { recursive: true });
  writeFileSync(statePath(), JSON.stringify({ ...readState(), ...s }, null, 2));
};
const projects = () => {
  const st = readState();
  const list = Array.isArray(st.projects) ? st.projects : [];
  if (st.appDir && !list.some((p) => p.path === st.appDir)) list.push({ path: st.appDir, lastOpened: 0 }); // venía de una versión anterior
  return list;
};
const saveProjects = (list) => writeState({ projects: list, appDir: undefined });

/** Al abrir la app desde el menú/Finder el PATH es mínimo: se toma el del shell de la persona para que se vean git, node y sus herramientas. */
function fixPath() {
  if (process.platform === "win32") return Promise.resolve();
  // Un shell interactivo y de login (carga .bashrc/.zshrc, nvm…) puede tardar segundos: se hace sin bloquear la ventana.
  return new Promise((resolve) => {
    let out = "";
    let child;
    try {
      child = spawn(process.env.SHELL || "/bin/sh", ["-ilc", 'printf "%s" "$PATH"'], { stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return resolve();
    }
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); resolve(); }, 4000);
    child.stdout.on("data", (d) => (out += d));
    child.on("error", () => { clearTimeout(timer); resolve(); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut || code !== 0) return resolve();
      const p = out.trim().split("\n").pop();
      if (p && p.includes("/")) process.env.PATH = p;
      resolve();
    });
  });
}

async function loadCore() {
  const url = (f) => pathToFileURL(path.join(coreDir, "dist", f)).href;
  const [server, updater, ai, doctor, init, aiInfo, framework, paths] = await Promise.all([import(url("server.js")), import(url("updater.js")), import(url("ai.js")), import(url("doctor.js")), import(url("init.js")), import(url("aiInfo.js")), import(url("framework.js")), import(url("paths.js"))]);
  return { startUi: server.startUi, checkForUpdate: updater.checkForUpdate, getChannel: updater.getChannel, setChannel: updater.setChannel, currentVersion: updater.currentVersion, loadAiConfig: ai.loadAiConfig, globalAiPath: ai.globalAiPath, systemChecks: doctor.systemChecks, aiInfo: aiInfo.aiInfo, aiProblems: aiInfo.aiProblems, initProject: init.initProject, detectFramework: framework.detectFramework, canonicalProjectPath: paths.canonicalProjectPath, removeProjectData: paths.removeProjectData, hasHtmlReport: paths.hasHtmlReport, projectDataDir: paths.projectDataDir };
}

// ───────── Chromium (Playwright): se descarga la primera vez, desde la pantalla de Inicio ─────────
// `playwright` no exporta «./cli.js»: se resuelve el paquete y se busca el archivo al lado.
function playwrightCli() {
  const cli = path.join(path.dirname(requireCore.resolve("playwright")), "cli.js");
  if (!existsSync(cli)) throw new Error(`No se encuentra ${cli}`);
  return cli;
}
const chromiumInstalled = () => {
  try {
    return existsSync(requireCore("playwright").chromium.executablePath());
  } catch {
    return false;
  }
};
const send = (line) => win && !win.isDestroyed() && win.webContents.send("home:log", line);

function installChromium() {
  if (installingChromium) return Promise.resolve(false);
  installingChromium = true;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [playwrightCli(), "install", "chromium"], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    const feed = (buf) => {
      const last = String(buf).replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean).pop();
      if (last) send(`chromium:${last}`);
    };
    child.stdout.on("data", feed);
    child.stderr.on("data", feed);
    child.on("error", () => resolve(false));
    child.on("exit", (c) => resolve(c === 0));
  }).finally(() => {
    installingChromium = false;
  });
}

// ───────── Proyectos + servidor local ─────────
async function openProject(appDir, tab) {
  await userPath;
  appDir = core.canonicalProjectPath(appDir);
  if (removingProjects.has(appDir)) throw new Error("Se están eliminando los datos del proyecto.");
  if (!chromiumInstalled()) throw new Error("Falta el navegador de capturas: espera a que termine la descarga.");
  if (!projectServers.has(appDir)) {
    const entry = {};
    entry.pending = core.startUi(appDir, 0, { installUpdate, onJob }).then((server) => {
      entry.server = server;
      return server;
    }, (error) => {
      projectServers.delete(appDir);
      throw error;
    });
    projectServers.set(appDir, entry);
  }
  const server = await projectServers.get(appDir).pending;
  if (removingProjects.has(appDir)) throw new Error("Se están eliminando los datos del proyecto.");
  ui = server;
  const list = projects().filter((p) => core.canonicalProjectPath(p.path) !== appDir);
  list.unshift({ path: appDir, lastOpened: Date.now() });
  saveProjects(list);
  win.setTitle(`Chip Chop · ${path.basename(appDir)}`);
  await win.loadURL(ui.url);
  if (tab) await showUiTab(tab);
}

/** Cambia de pestaña en la interfaz del proyecto (la misma que se usa con el ratón). Solo nombres conocidos. */
async function showUiTab(tab) {
  if (!["informes", "comparar", "ia"].includes(tab)) return false;
  return win.webContents.executeJavaScript(`(function(){var b=document.querySelector('[data-tab="${tab}"]');if(!b)return false;b.click();return true})()`).catch(() => false);
}

async function goHome(tab = "proyectos") {
  if (!win || win.isDestroyed()) createWindow();
  ui = null;
  win.setTitle("Chip Chop");
  await win.loadFile(path.join(here, "home", "index.html"), { query: { tab } });
}

async function removeProject(dir) {
  if (!projects().some((p) => p.path === dir)) throw new Error("Proyecto desconocido");
  const key = core.canonicalProjectPath(dir);
  if (removingProjects.has(key)) throw new Error("Se están eliminando los datos del proyecto.");
  removingProjects.add(key);
  try {
    const entry = projectServers.get(key);
    if (entry) {
      const server = await entry.pending.catch(() => undefined);
      if (server) {
        if (ui === server) await goHome();
        await server.close();
      }
      projectServers.delete(key);
    }
    await core.removeProjectData(key);
    const remaining = projects().filter((p) => core.canonicalProjectPath(p.path) !== key);
    writeState({ projects: remaining, appDir: undefined, setupDone: true });
  } finally { removingProjects.delete(key); }
}

function createWindow() {
  const rb = restoredBounds();
  win = new BrowserWindow({ width: rb.width, height: rb.height, ...(rb.x !== undefined ? { x: rb.x, y: rb.y } : {}), minWidth: 900, minHeight: 600, autoHideMenuBar: process.platform !== "darwin", backgroundColor: "#F1DFB8", title: "Chip Chop", icon: path.join(here, "build", "icon.png"), webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: path.join(here, "preload.cjs") } });
  win.webContents.setWindowOpenHandler(({ url }) => {
    const homeTab = homeUrls.get(url.replace(/\/$/, ""));
    if (homeTab) {
      void goHome(homeTab).catch((error) => console.error("No se pudo abrir Inicio:", error));
      return { action: "deny" };
    }
    if (ui && url.startsWith(new URL(ui.url).origin)) return { action: "allow" }; // los informes se abren en otra ventana
    shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (url.startsWith("file:")) return;
    if (!ui || !url.startsWith(new URL(ui.url).origin)) {
      e.preventDefault();
      shell.openExternal(url);
    }
  });
  if (rb.maximized) win.maximize();
  for (const ev of ["resize", "move", "maximize", "unmaximize"]) win.on(ev, saveWindowSoon);
  win.on("close", (e) => {
    saveWindowState();
    if (!quitting && !quitApproved && runningJobs > 0 && process.env.CHIPCHOP_SMOKE !== "1") {
      const r = dialog.showMessageBoxSync(win, { type: "warning", buttons: ["Seguir esperando", "Cerrar y cancelar"], defaultId: 0, cancelId: 0, title: "Hay un trabajo en marcha", message: "Hay una captura, comparación o generación en curso.", detail: "Si cierras ahora se cancelará y se conservarán las capturas parciales." });
      if (r === 0) e.preventDefault();
      else quitApproved = true;
    }
  });
  win.on("closed", () => (win = null));
}

// ───────── Actualizaciones ─────────
// El núcleo decide qué versión toca según el canal («Solo estables» / «Últimas»); aquí se instala.
async function installUpdate(log) {
  const info = await core.checkForUpdate();
  if (!info.available) {
    log(`ya estás al día (${info.current}, canal ${info.channel})`);
    return info;
  }
  const pkgKind = process.platform === "linux" && !process.env.APPIMAGE ? linuxPackageKind() : null;
  const mode = updateMode({ platform: process.platform, appImage: Boolean(process.env.APPIMAGE), packageKind: pkgKind });
  if (app.isPackaged && mode === "package") {
    // .deb/.rpm: descarga, pide la contraseña de administrador (polkit), instala y reabre la app sola.
    try {
      await installLinuxPackage({ version: info.latest, kind: pkgKind, log });
    } catch (e) {
      if (e.code === "NO_ASSET") {
        log("este paquete no tiene instalador automático: se abre la página de descargas");
        await shell.openExternal(info.url || RELEASES_URL);
        return { ...info, manual: true };
      }
      throw e;
    }
    log("descargada e instalada; reiniciando chip-chop");
    setTimeout(() => { app.relaunch(); app.exit(0); }, 1500);
    return { ...info, restart: true };
  }
  if (!app.isPackaged || mode === "manual") {
    log(`hay una versión nueva (${info.latest}): se abre la página de descargas para instalarla a mano`);
    await shell.openExternal(info.url || RELEASES_URL);
    return { ...info, manual: true };
  }
  const feed = feedForVersion(info.latest);
  autoUpdater.autoDownload = false;
  autoUpdater.allowPrerelease = true;
  autoUpdater.allowDowngrade = false;
  autoUpdater.setFeedURL({ provider: "generic", url: feed.url, channel: feed.channel });
  log(`descargando ${info.latest}`);
  autoUpdater.removeAllListeners("download-progress");
  autoUpdater.on("download-progress", (p) => log(`progreso: ${Math.round(p.percent)}%`));
  const found = await autoUpdater.checkForUpdates();
  if (!found?.updateInfo) throw new Error("el actualizador no encontró la versión");
  await autoUpdater.downloadUpdate();
  log("descargada; la app se reinicia para instalar");
  // En silencio: el instalador de Windows es un asistente y se quedaría esperando un clic con la app ya cerrada.
  setTimeout(() => autoUpdater.quitAndInstall(true, true), 800);
  return { ...info, restart: true };
}

// ───────── Pantalla de Inicio: lo que pide la interfaz ─────────
const FRAMEWORKS = ["angularjs", "angular", "react", "other"];

/** Última comparación guardada de un proyecto (la del report.json más reciente), o null. Nunca lanza. */
function lastReport(dir) {
  const root = path.join(dir, ".chipchop", "reports");
  let best = null;
  try {
    for (const d of readdirSync(root)) {
      if (!core.hasHtmlReport(dir, d)) continue;
      try {
        const r = JSON.parse(readFileSync(path.join(root, d, "report.json"), "utf8"));
        const at = Date.parse(r.generatedAt);
        if (!r.summary || Number.isNaN(at) || (best && at <= best.at)) continue;
        const s = r.summary;
        const n = (k) => Number(s[k]) || 0;
        const changed = n("visualOnly") + n("structural") + n("added") + n("removed");
        best = { at, dir: d, base: String(r.base?.name ?? "?"), head: String(r.head?.name ?? "?"), mode: r.mode === "flow-audit" ? "flow-audit" : "restyle", states: n("identical") + changed + n("failed"), failed: n("failed"), changed, result: n("failed") > 0 ? "failed" : changed > 0 ? "changes" : "identical" };
      } catch {
        /* informe ilegible: se ignora */
      }
    }
  } catch {
    /* no hay carpeta de informes */
  }
  return best && { ...best, generatedAt: best.at, at: undefined };
}

function homeState() {
  let ai = { providers: {}, stages: {}, globalPath: core.globalAiPath(), error: "" };
  try {
    const cfg = core.loadAiConfig(app.getPath("userData"));
    ai = { ...ai, providers: cfg.providers, stages: cfg.stages };
  } catch (e) {
    ai.error = String(e?.message ?? e);
  }
  const savedProjects = projects();
  return {
    smoke: SMOKE,
    setupDone: SMOKE || Boolean(readState().setupDone) || savedProjects.length > 0,
    os: process.platform,
    version: app.getVersion(),
    platform: `${process.platform} ${process.arch}`,
    channel: core.getChannel(),
    updateMode: updateMode({ platform: process.platform, appImage: Boolean(process.env.APPIMAGE), packageKind: process.platform === "linux" && !process.env.APPIMAGE ? linuxPackageKind() : null }),
    cssHref: pathToFileURL(path.join(coreDir, "ui", "style.css")).href,
    aiEditorHref: pathToFileURL(path.join(coreDir, "ui", "ai-editor.js")).href,
    updateModalHref: pathToFileURL(path.join(coreDir, "ui", "update-modal.js")).href,
    logoHref: pathToFileURL(path.join(coreDir, "ui", "favicon.svg")).href,
    chromium: { installed: chromiumInstalled() },
    projects: savedProjects.map((p) => ({ path: p.path, name: path.basename(p.path), lastOpened: p.lastOpened || 0, exists: existsSync(p.path), initialized: existsSync(path.join(p.path, ".chipchop")), framework: core.detectFramework(p.path).framework, task: projectServers.get(core.canonicalProjectPath(p.path))?.server?.task(), lastReport: lastReport(p.path) })),
    ai,
  };
}

function saveAi(stages) {
  const yaml = requireCore("yaml");
  const file = core.globalAiPath();
  const known = Object.keys(core.loadAiConfig(app.getPath("userData")).providers);
  let cur = {};
  try {
    cur = yaml.parse(readFileSync(file, "utf8")) ?? {};
  } catch {
    /* no había fichero */
  }
  cur.stages = cur.stages ?? {};
  for (const [stage, v] of Object.entries(stages ?? {})) {
    if (!["discover", "flows", "mocks", "repair"].includes(stage) || !known.includes(v.provider)) throw new Error(`Valor no válido para ${stage}`);
    cur.stages[stage] = { ...(cur.stages[stage] ?? {}), provider: v.provider, ...(v.model ? { model: v.model } : {}) };
    if (!v.model) delete cur.stages[stage].model;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, yaml.stringify(cur));
  core.loadAiConfig(app.getPath("userData")); // lanza si el resultado no valida
}

/** Equivalente a `chip-chop init` (sin --force: nunca pisa nada). */
function initProjectIn(dir, framework) {
  if (!projects().some((p) => p.path === dir)) throw new Error("Proyecto desconocido");
  if (!existsSync(dir)) throw new Error("La carpeta ya no existe");
  if (existsSync(path.join(dir, ".chipchop"))) throw new Error("Este proyecto ya está inicializado");
  const fw = framework === undefined ? core.detectFramework(dir).framework : framework;
  if (!FRAMEWORKS.includes(fw)) throw new Error("Marco no válido");
  const r = core.initProject(dir, { framework: fw });
  return { created: r.created, skipped: r.skipped, framework: fw };
}

function registerIpc() {
  ipcMain.handle("home:finishSetup", () => writeState({ setupDone: true }));
  ipcMain.handle("home:aiInfo", async (_e, refresh) => {
    await userPath;
    const cfg = core.loadAiConfig(app.getPath("userData"));
    const info = await core.aiInfo(cfg, Boolean(refresh));
    return { info, problems: core.aiProblems(cfg, info) };
  });
  ipcMain.handle("home:systemChecks", async () => {
    await userPath;
    return core.systemChecks();
  });
  ipcMain.handle("home:state", () => homeState());
  ipcMain.handle("home:tasks", () => projects().map(({ path }) => ({ path, task: projectServers.get(core.canonicalProjectPath(path))?.server?.task() })));
  ipcMain.handle("home:addProject", async () => {
    const r = await dialog.showOpenDialog(win, { title: "Elige la carpeta del proyecto (la app que quieres auditar)", properties: ["openDirectory", "createDirectory"] });
    if (r.canceled) return null;
    await openProject(r.filePaths[0]);
    return r.filePaths[0];
  });
  ipcMain.handle("home:openProject", (_e, dir) => {
    if (!projects().some((p) => p.path === dir)) throw new Error("Proyecto desconocido");
    return openProject(dir);
  });
  ipcMain.handle("home:openReports", (_e, dir) => {
    if (!projects().some((p) => p.path === dir)) throw new Error("Proyecto desconocido");
    return openProject(dir, "informes");
  });
  ipcMain.handle("home:initProject", (_e, dir, framework) => initProjectIn(String(dir), framework === undefined ? undefined : String(framework)));
  ipcMain.handle("home:dropProject", async (_e, dir) => {
    if (typeof dir !== "string" || !isDir(dir)) throw new Error("Eso no es una carpeta: arrastra la carpeta de tu app, no un archivo.");
    await openProject(dir);
    return dir;
  });
  ipcMain.handle("home:removeProject", (event, dir, confirmed) => {
    const page = new URL(event.senderFrame.url);
    page.search = "";
    if (confirmed !== true || event.sender !== win?.webContents || page.href !== pathToFileURL(path.join(here, "home", "index.html")).href) {
      throw new Error("Confirma la eliminación desde Tus proyectos.");
    }
    return removeProject(dir);
  });
  ipcMain.handle("home:checkUpdate", () => core.checkForUpdate().catch((e) => ({ error: e.message, channel: core.getChannel(), available: false })));
  ipcMain.handle("home:installUpdate", () => installUpdate(send));
  ipcMain.handle("home:setChannel", (_e, c) => {
    if (c !== "stable" && c !== "latest") throw new Error("Canal no válido");
    core.setChannel(c);
  });
  ipcMain.handle("home:installChromium", () => installChromium());
  ipcMain.handle("home:saveAi", (_e, stages) => saveAi(stages));
  ipcMain.handle("home:openExternal", (_e, url) => (/^https:\/\/github\.com\/ElMaxter99\//.test(String(url)) ? shell.openExternal(url) : undefined));
}

function buildMenu() {
  const mac = process.platform === "darwin";
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(mac ? [{ role: "appMenu" }] : []),
      { label: "Archivo", submenu: [{ label: "Inicio", accelerator: "CmdOrCtrl+H", click: () => goHome() }, { type: "separator" }, mac ? { role: "close" } : { role: "quit", label: "Salir" }] },
      { label: "Ver", submenu: [{ role: "reload" }, { role: "toggleDevTools" }, { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { role: "togglefullscreen" }] },
      { label: "Ayuda", submenu: [{ label: "Versiones publicadas", click: () => shell.openExternal(RELEASES_URL) }, { label: "Documentación", click: () => shell.openExternal("https://github.com/ElMaxter99/chip-chop#readme") }, { label: `Versión ${app.getVersion()}`, enabled: false }] },
    ]),
  );
}

app.on("second-instance", (_e, argv, cwd) => {
  const dir = folderFromArgs(argv, cwd);
  if (dir && core) openFolder(dir);
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});
app.on("window-all-closed", () => app.quit());
let quitting = false;
let quitApproved = false;
app.on("before-quit", (event) => {
  if (quitting || !projectServers.size) return;
  event.preventDefault();
  if (runningJobs > 0 && !quitApproved) {
    const choice = dialog.showMessageBoxSync(...(win ? [win] : []), {
      type: "warning", buttons: ["Seguir trabajando", "Cancelar tareas y salir"], defaultId: 0, cancelId: 0,
      title: "Hay tareas en curso", message: "Si sales, se cancelarán las tareas y se conservarán las capturas parciales.",
    });
    if (choice === 0) return;
  }
  quitting = true;
  Promise.allSettled([...projectServers.values()].map(({ pending }) => pending.then((server) => server.close()))).then(() => app.quit());
});

app.whenReady().then(async () => {
  // La ventana sale ya, con el logo animado, y va contando qué está haciendo mientras arranca el resto.
  createWindow();
  await win.loadFile(path.join(here, "home", "splash.html")).catch(() => {});
  const boot = (message, detail) => win?.webContents.executeJavaScript(
    `window.__boot?.(${JSON.stringify(message)}, ${JSON.stringify(detail)})`
  ).catch(() => {});
  const t0 = Date.now();
  const lap = (what) => console.log(`[arranque] ${what}: ${Date.now() - t0} ms`);
  buildMenu();
  try {
    await boot("Cargando el motor de capturas…", "Estamos cargando el código que abre y compara tus proyectos.");
    userPath = fixPath().then(() => lap("PATH del usuario"));
    core = await loadCore();
    registerIpc();
    lap("motor cargado");
    await boot("Abriendo la pantalla de Inicio…", "A continuación se cargarán tus proyectos y el estado del navegador de capturas.");
    await goHome();
    lap("pantalla de inicio cargada");
    if (SMOKE) {
      // prueba automática: sin diálogos ni descargas. Comprueba Inicio (preload + estado + lo nuevo) y la interfaz de un proyecto.
      playwrightCli();
      const run = (js) => win.webContents.executeJavaScript(js);
      const must = (cond, msg) => {
        if (!cond) throw new Error(`smoke: ${msg}`);
      };
      const title = await run("document.title");
      // 1) proyecto nuevo sin .chipchop → «Inicializar» (misma función que `chip-chop init`)
      const proj = process.env.CHIPCHOP_APP_DIR;
      saveProjects([{ path: proj, lastOpened: 0 }]);
      let st = await run('window.chipchop.invoke("home:state")');
      must(st.projects.length === 1 && !st.projects[0].initialized && !st.projects[0].lastReport, "proyecto sin inicializar");
      const bad = await run(`window.chipchop.invoke("home:initProject", ${JSON.stringify(proj)}, "nope").then(()=>"sin error",e=>"error")`);
      must(bad === "error", "debe rechazar un marco desconocido");
      const bad2 = await run('window.chipchop.invoke("home:initProject", "/no/es/un/proyecto").then(()=>"sin error",e=>"error")');
      must(bad2 === "error", "debe rechazar proyectos desconocidos");
      const init = await run(`window.chipchop.invoke("home:initProject", ${JSON.stringify(proj)})`);
      must(init.created.includes("config.yaml") && existsSync(path.join(proj, ".chipchop", "config.yaml")), "init no creó config.yaml");
      const again = await run(`window.chipchop.invoke("home:initProject", ${JSON.stringify(proj)}).then(()=>"sin error",e=>"error")`);
      must(again === "error", "no debe reinicializar");
      // 2) último informe
      const rep = path.join(proj, ".chipchop", "reports", "main__vs__rama");
      mkdirSync(rep, { recursive: true });
      const report = { app: "x", base: { name: "main" }, head: { name: "rama" }, mode: "restyle", generatedAt: "2026-01-15T10:00:00Z", summary: { identical: 2, visualOnly: 1, structural: 0, added: 0, removed: 0, failed: 0 }, states: [] };
      writeFileSync(path.join(rep, "report.json"), JSON.stringify(report));
      writeFileSync(path.join(rep, "report.html"), "<h1>Informe de prueba</h1>");
      const orphan = path.join(proj, ".chipchop", "reports", "incompleto");
      mkdirSync(orphan);
      writeFileSync(path.join(orphan, "report.json"), JSON.stringify({ ...report, generatedAt: "2026-02-01T10:00:00Z" }));
      writeFileSync(path.join(proj, ".chipchop", "reports", "roto.json"), "{");
      st = await run('window.chipchop.invoke("home:state")');
      const lr = st.projects[0].lastReport;
      must(st.projects[0].initialized && lr && lr.states === 3 && lr.result === "changes" && lr.dir === "main__vs__rama", "último informe");
      // 3) la pantalla pinta lo nuevo (recarga Inicio y espera a que se dibuje)
      await win.loadFile(path.join(here, "home", "index.html"));
      const dom = await run(`new Promise((ok)=>{var n=0;(function w(){var t=document.getElementById("proyectos");if(t&&t.querySelector(".proj")||n++>100)return ok({tabs:document.querySelectorAll('[role=tab]').length,sel:document.querySelectorAll('[role=tab][aria-selected=true]').length,rep:/3 estados/.test(t.textContent)&&/cambios/.test(t.textContent),btn:!!t.querySelector("[data-reports]"),init:!!t.querySelector("[data-init]")});setTimeout(w,50)})()})`);
      must(dom.tabs === 3 && dom.sel === 1 && dom.rep && dom.btn && !dom.init, `DOM de Inicio ${JSON.stringify(dom)}`);
      must(await run(`(() => {
        const brand = document.getElementById("cc-home");
        document.getElementById("tab-ajustes").click();
        brand.querySelector("img").click();
        return brand === document.querySelector(".top-in").firstElementChild &&
          brand.querySelector("img").src.endsWith("/favicon.svg") &&
          document.getElementById("tab-proyectos").getAttribute("aria-selected") === "true";
      })()`), "la marca de Inicio debe abrir Proyectos");
      // 4) ai.yaml global roto: la pantalla de IA lo dice (y git se sigue comprobando)
      const home = mkdtempSync(path.join(tmpdir(), "cc-smoke-home-"));
      const prev = process.env.CHIPCHOP_HOME;
      process.env.CHIPCHOP_HOME = home;
      writeFileSync(path.join(home, "ai.yaml"), "stages: [\n  : :");
      const broken = await homeState();
      must(broken.ai.error && (await run('window.chipchop.invoke("home:systemChecks")')).some((c) => c.name === "git"), "ai.yaml roto debe informar");
      await win.loadFile(path.join(here, "home", "index.html"));
      await run(`new Promise((resolve) => {
        function openAi() {
          if (document.getElementById("boot")) return setTimeout(openAi, 25);
          document.getElementById("tab-ia").click();
          resolve();
        }
        openAi();
      })`);
      const ai = await run(`new Promise((ok)=>{var n=0;(function w(){var t=document.getElementById("ia");if(t&&t.querySelector("[data-ai-error]")||n++>100)return ok(!!(t&&t.querySelector("[data-ai-error]")&&!t.querySelector("#saveAi")));setTimeout(w,50)})()})`);
      must(ai === true, "la pantalla de IA debe mostrar el error del ai.yaml");
      if (prev === undefined) delete process.env.CHIPCHOP_HOME;
      else process.env.CHIPCHOP_HOME = prev;
      const st2 = `${st.version} ${st.projects.length}`;
      await ui?.close();
      const removalHome = mkdtempSync(path.join(tmpdir(), "cc-smoke-removal-"));
      process.env.CHIPCHOP_HOME = removalHome;
      ui = await core.startUi(proj, 0, { installUpdate });
      const smokeServer = ui;
      await win.loadURL(ui.url);
      must(await showUiTab("informes"), "no se pudo abrir la pestaña Informes del proyecto");
      const uiTitle = await win.webContents.executeJavaScript("document.title");
      const api = await win.webContents.executeJavaScript('fetch("/api/project").then(r=>r.json()).then(j=>"ok")').catch((e) => `ERR ${e}`);
      must(await run(`(() => {
        const brand = document.querySelector(".top-in").firstElementChild;
        return brand.id === "cc-home" && brand.querySelector("img").src.endsWith("/favicon.svg") &&
          brand.querySelector(".brand").textContent === "chip-chop";
      })()`), "la cabecera de proyecto debe empezar por el logo y el nombre");
      const navLabels = '[...document.querySelectorAll(".app-nav button")].map(b => b.textContent).join(" · ")';
      const projectNav = await run(navLabels);
      must(projectNav === "Proyectos · IA · Ajustes", "secciones comunes en el proyecto");
      for (const [selector, tab] of [["[data-home=ia]", "ia"], ["[data-home=ajustes]", "ajustes"], ["#ver", "ajustes"], ["[data-home=proyectos]", "proyectos"], ["#cc-home .brand", "proyectos"]]) {
        await win.webContents.executeJavaScript(`document.querySelector(${JSON.stringify(selector)}).click()`, true).catch(() => {});
        for (let attempt = 0; attempt < 100 && !win.webContents.getURL().startsWith("file:"); attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        must(win.webContents.getURL().startsWith("file:"), `${selector} abre Inicio`);
        must(await run(`new Promise((resolve) => {
          let attempts = 0;
          function waitForTab() {
            const tab = document.querySelector("#tab-${tab}[aria-selected=true]");
            if (tab && document.querySelector("#ver")?.textContent !== "v…") return resolve(true);
            if (++attempts >= 100) return resolve(false);
            setTimeout(waitForTab, 50);
          }
          waitForTab();
        })`), `${selector} selecciona ${tab}`);
        must(await run(navLabels) === projectNav, "Inicio y Proyecto deben mostrar las mismas secciones");
        await win.loadURL(smokeServer.url);
      }
      // 5) El modal cancela sin borrar, y al confirmar desaparecen los datos locales y el historial de ese proyecto.
      const work = core.projectDataDir(proj);
      mkdirSync(path.join(work, "workspaces"), { recursive: true });
      writeFileSync(path.join(work, "base"), "develop");
      writeFileSync(path.join(work, "workspaces", "0123456789abcdef.json"), "{}");
      const source = path.join(proj, "index.html");
      const globalSetting = path.join(removalHome, "preferences.txt");
      writeFileSync(source, "<h1>Mi proyecto</h1>");
      writeFileSync(globalSetting, "preferencias compartidas");
      projectServers.set(core.canonicalProjectPath(proj), { pending: Promise.resolve(smokeServer), server: smokeServer });
      await goHome();
      const waitForRemove = `new Promise((resolve) => {
        let attempts = 0;
        const check = () => document.querySelector("[data-rm]") ? resolve(true) : ++attempts < 100 ? setTimeout(check, 50) : resolve(false);
        check();
      })`;
      must(await run(waitForRemove), "debe aparecer Eliminar proyecto");
      must(await run(`(() => {
        document.querySelector("[data-rm]").click();
        const d = document.querySelector("[role=alertdialog]");
        const canCancel = document.activeElement?.textContent === "Cancelar";
        const explains = d?.textContent.includes(".chipchop");
        d.querySelector("button").click();
        return canCancel && explains;
      })()`), "el modal explica el borrado y selecciona Cancelar");
      must(existsSync(rep) && existsSync(work), "Cancelar conserva los datos");
      await run(`document.querySelector("[data-rm]").click(); document.querySelector("[role=alertdialog] .modal-f .p").click()`);
      for (let attempt = 0; attempt < 100 && projects().length; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      must(projects().length === 0 && !existsSync(path.join(proj, ".chipchop")) && !existsSync(work), "confirmar elimina la lista y los datos guardados");
      must(!smokeServer.server.listening && existsSync(source) && existsSync(globalSetting), "cerrar el servidor y conservar el código y los ajustes comunes");
      saveProjects([{ path: proj, lastOpened: 0 }]);
      const fresh = await homeState();
      must(!fresh.projects[0].initialized && !fresh.projects[0].lastReport && !fresh.projects[0].task, "al volver a añadir no reaparecen los datos borrados");
      console.log(`SMOKE_OK home=${title} state=${st2} init=${init.created.length} report=${lr.result} aiError=${broken.ai.error ? "ok" : "no"} ui=${uiTitle} project=${api} app=${app.getVersion()}`);
      app.exit(0);
    }
  } catch (e) {
    if (process.env.CHIPCHOP_SMOKE === "1") {
      console.error(`SMOKE_FAIL ${e?.stack || e}`);
      app.exit(1);
    }
    dialog.showErrorBox("Chip Chop no pudo arrancar", String(e?.stack || e));
    app.quit();
  }
});
