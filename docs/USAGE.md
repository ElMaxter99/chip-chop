# Using chip-chop on your app

## 1. Install

### Installers (desktop app, no terminal needed)

From the [latest GitHub Release](https://github.com/ElMaxter99/chip-chop/releases) download the file for your system:

| System | File |
| --- | --- |
| Windows 10/11 (64-bit) | `chip-chop-<version>-win-x64.exe` |
| macOS, Apple silicon (untested) | `chip-chop-<version>-mac-arm64.dmg` |
| macOS, Intel (untested) | `chip-chop-<version>-mac-x64.dmg` |
| Debian, Ubuntu, Mint | `chip-chop-<version>-linux-amd64.deb` |
| Fedora, openSUSE | `chip-chop-<version>-linux-x86_64.rpm` |
| Any other Linux | `chip-chop-<version>-linux-x86_64.AppImage` |

The installers are **not signed**: Windows SmartScreen and macOS Gatekeeper warn the first time (Windows: *More info → Run anyway*; macOS: right-click → *Open*, or `xattr -cr "/Applications/Chip Chop.app"`). The app opens on a **Home** screen: your projects (add, open, remove from the list), the default AI settings for every project, and settings (version, update channel, system status). On first launch it downloads Chromium once, with progress shown on that screen. Inside a project, *‹ Inicio* (or Ctrl/⌘+H) goes back to Home. You can also drag a project folder onto Home, or pass it on the command line (`Chip Chop <folder>`); the window remembers its size and position, a system notification tells you when a long capture/compare/AI job finishes while the window is in the background, and closing with a job running asks first. Updates: Home → *Ajustes* (or the *Project* tab inside a project) (Windows and AppImage install by themselves; macOS, `.deb` and `.rpm` open the downloads page).

### Terminal bundles

Download `chip-chop-<version>-linux.tar.gz` from the [latest GitHub Release](https://github.com/ElMaxter99/chip-chop/releases), then:

```bash
tar xzf chip-chop-*-linux.tar.gz
./chip-chop-*-linux/install.sh      # installs to ~/.local, downloads Chromium
chip-chop doctor
```

On Windows, unzip `chip-chop-<version>-windows.zip` and run, in PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File .\chip-chop-<version>-windows\install.ps1
```

Open a new terminal afterwards. Linux and Windows are the validated platforms.

**macOS (untested):** a `chip-chop-<version>-macos.tar.gz` bundle is published too (`tar xzf … && ./chip-chop-*-macos/install.sh`, then add `~/.local/bin` to `~/.zshrc`'s PATH). Nobody has run chip-chop on a real Mac yet; CI only checks that it installs and starts on a macOS runner (informational, it never blocks a release). Expect to find rough edges and report them.
Set `build.nodeVersion` to select the Node version for a legacy build. Without that setting, Chip Chop reads each branch's `.nvmrc` in the build directory or project root. Chip Chop looks for that version among those installed with nvm (nvm-windows on Windows), fnm and Volta, and uses the npm of that installation, even if your terminal has another Node active. Aliases such as `lts/*` only work with nvm on macOS and Linux. If the version is not installed, install it with your Node manager and validate again. If the desktop environment omits npm from its PATH, Chip Chop also checks the normal installation paths.

**Reusing your dependencies:** if the `node_modules` of your project folder already satisfies the `package.json` (and the npm lockfile, if there is one) of the branch, Chip Chop copies it to the temporary checkout instead of installing. Your install scripts (`postinstall`, `prepare`…) still run, and packages with compiled code are rebuilt if the folder was installed with another Node version. Otherwise it installs as usual, and the log says why. This needs a plain `npm install` or `npm ci` as the install command and does not cover npm workspaces. Delete `node_modules` in your folder to force an install. It does not apply to `engine: v2`.

**Private npm registries:** the install reads your `~/.npmrc` as usual. If the project has an `.npmrc` that is not in Git, Chip Chop copies it to the temporary checkout for the install and removes it before the build. An `.npmrc` committed in the branch wins. If the registry still refuses access, Chip Chop copies the `node_modules` of your project folder to the temporary checkout and runs `npm install` again, so only packages that the branch changes need the registry. Your folder is not modified. This does not apply to `engine: v2`, which hides your `~/.npmrc`.

After confirming the initial project configuration, open **Configuración → Configuración de ejecución**.
Choose **Todo el proyecto** for defaults or select a specific Git ref to customize Node, the build directory,
the install and build commands, or the capture server. An unchecked branch section inherits the defaults.
These settings are stored in `.chipchop/config.yaml`; the `branchOverrides` keys match the selected refs exactly.
Build overrides inherit individual fields and a server override supplies its own full `serve` section.

![Execution settings for a specific Git branch](screenshots/ui-ejecucion.png)

Open **Espacios de trabajo → Nuevo espacio** to name a comparison and choose its two refs.
The workspace shows what is ready and what will run next. **Preparar y generar informe** creates the shared
project catalog if needed, runs both branches, and saves an HTML report. If a branch moves, **Actualizar y continuar**
can keep the other branch's compatible captures. Each report stays in the space's history with both commit IDs.
The desktop header keeps **Proyectos**, **IA**, **Ajustes**, and the installed version available while you work inside a project. Reopen the project to continue in the same workspace. Use **Configuración del proyecto → Preparación avanzada** for the traditional project controls.
Automatic execution inspects the checkout for each ref separately and uses its declared npm
scripts or local Gulp task. If the build leaves several plausible entry pages, the configured AI provider
may receive the names of those pages and bounded excerpts of the build configuration. The provider can
pick an existing page, and Chip Chop checks that the server responds before starting Chromium.
With the CLI, `--ai-runtime` opts into that consultation. Projects with custom launchers can keep an
explicit build or server recipe in **Configuración de ejecución**.

(The plain `chip-chop-<version>.tgz` is also attached: `npm install -g ./chip-chop-<version>.tgz` and `npx playwright install chromium`.)

`doctor` checks Node (22+), git, Chromium and whether the `claude` / `copilot` / `codex` CLIs can be found (on your `PATH`, in the system `PATH` or in the usual install folders such as `~/.local/bin`, npm's global folder or winget's links).
Only the CLIs you actually configure for a stage are needed.

## 2. Prepare the app (AngularJS example)

Run everything from the root of the app you audit.

```bash
chip-chop init --framework angularjs
```

This creates `.chipchop/` with a config, a starter state and flow, `ai.yaml` and the AI guides
(`.chipchop/ai/`). Then let your AI CLI read the source and write the rest:

```bash
chip-chop ai test claude --model haiku --authorize   # confirms the CLI answers
chip-chop ai run --authorize             # discover -> flows -> mocks, then validate and repair
```

Or do the same from the browser with `chip-chop ui` (tab *IA* to choose the provider and model per stage,
tab *Run* to start it). Review what the AI wrote: states, flows and mocks are plain YAML/JSON.
The *IA* tab shows the saved choices while it checks the installed tools. Use *Actualizar modelos* to check again or *Probar* to send a small request with the current selection.

Things to check by hand in `.chipchop/config.yaml` for an old AngularJS app: the build and serve commands,
the Node version the build needs (`build.nodeVersion`), and the external image hosts.

For static build output, set `serve.staticDir` to the directory that contains `index.html`
and use `serve.url: http://localhost:{port}`. Chip Chop serves these files on loopback.
Keep `serve.command` for dev servers and server-rendered apps.
With the legacy `npx --yes http-server . -p {port} -s` recipe, Chip Chop checks for
`index.html` at the root after the build and can then use a single match inside a
conventional output directory such as `dist`, `build` or `www`. If the build uses a
custom directory, Chip Chop can also select a single `index.html` created or updated
by the build. When it cannot choose, the log lists possible entry pages found in the
checkout. Set `serve.staticDir` explicitly when there are multiple candidates. For an
entry with a different filename, set `serve.readyPath` and use that page in the catalog.

AngularJS notes (the reference is `examples/angularjs-demo`, run in CI):

- Hash routes are written `/#!/login` (or `/#/login` without the `!` prefix). Going from one hash route to another
  does not reload the page; chip-chop waits for AngularJS itself (`$http`, route templates and `$timeout` drained,
  at most 5 s per wait) before a screenshot, so you do not need `networkIdleMs` tweaks for `ngRoute` / `ui-router` chains.
  A page that polls with a long `$timeout` makes every wait last the full 5 s; prefer `$interval` for polling.
- `templateUrl` files and other same-origin static XHR (`.html`, `/i18n/*.json`) are served by your app and are not
  recorded as requests, so moving a template in a restyle is not a structural change. A same-origin JSON file that
  is not under `assets/`, `static/`, `i18n/`, `locales/` or `lang/` is an API call and needs a mock (or `passthrough`).
- Mock `match.url` is a path; a query string (`$http` `params`) and an origin are ignored, so `API_URL + "/items"` works.
- Password inputs have no ARIA role: target them with `selector: "input[name=pass]"`. `ng-click` on a `<div>` or an
  `<a>` without `href` has no button/link role either: use `selector` or `text`.
- Animations are frozen from the first paint (not only before the screenshot), so `ngAnimate` modals finish at once.

`--authorize` is the explicit opt-in for unattended runs that invoke a provider or may install, build or serve project code. Interactive runs ask for approval. A checkout makes a separate copy for capture. Project scripts still run with the app user's permissions.

The comparison checks the recorded browser, system, capture settings, inventory and mock responses, including fixture files. For an intentional difference, use **Permitir capturas incompatibles** or `--allow-incompatible`. The report lists the differences. Captures without compatibility metadata should be regenerated. Cancelled captures stay in `.chipchop/runs/` with a cancelled manifest and cannot be reused for a comparison.

## The local app

`chip-chop ui` opens the app in your browser (it only listens on 127.0.0.1 and needs the link it prints).
Tabs: **Espacios de trabajo** (guided comparison), **Informes** (all saved reports), and **Configuración**
(framework, runtime, AI and manual comparison). Use the version button for **Actualizar**.

## 3. Compare

```bash
chip-chop compare --base develop --head my-branch --authorize  # restyle: only pixels may change
chip-chop compare --base develop --head my-branch --mode flow-audit --authorize   # new flows are expected
```

Each ref is checked out into a temporary git worktree, built, served and captured; nothing in your
working tree is touched. The report is written to `.chipchop/reports/<base>__vs__<head>/report.html`
(also `REPORT.md` and `report.json`). The exit code is 1 when the gate fails, so it works in CI.
Use `--reuse` to compare existing captures without rebuilding.

## 4. Configure the AI

`.chipchop/ai.yaml` (per app) overrides `~/.chipchop/ai.yaml` (global). Every stage has its own provider
and model; model names are passed to the CLI as written.

```yaml
stages:
  discover: { provider: claude, model: sonnet }
  flows:    { provider: claude, model: haiku }
  mocks:    { provider: copilot, model: gpt-5-mini }
```

Providers: `claude` (Claude Code), `copilot` (GitHub Copilot CLI), `codex` (OpenAI Codex CLI, runs `codex exec --sandbox workspace-write`; log in once with `codex login`), or `custom` (any CLI, with `{prompt}` / `{model}` placeholders).
Prompts can be replaced with `settings.promptsDir` (`discover.md`, `flows.md`, `mocks.md`, `repair.md`).

## The v2 engine (in progress)

Off by default. Turn it on for one project with `engine: v2` in `.chipchop/config.yaml`, or for one run with
`CHIPCHOP_ENGINE=v2`. Without it, everything on this page works as before and the new commands only say how to enable them.
It supports AngularJS, Angular (2 and later) and React (alone or with React Router 1 to 8). Next.js, Remix, Gatsby and other frameworks
that draw on a server are not supported. What is read from each one: [W9-FRAMEWORKS](reorientation/W9-FRAMEWORKS.md).

| Command | What it does | Runs project commands |
| --- | --- | --- |
| `analyze --ref <ref>` | Routes, actions and calls found in the code of the ref | never |
| `demo --ref <ref>` | Opens the real app with a simulated backend. `r` + Enter restores the initial data; Ctrl+C ends it | yes |
| `discover --ref <ref>` | Explores within limits (`--max-duration-ms`, `--max-states`). A partial result is not an error | yes |
| `snapshot --ref <ref>` | Captures the ref. A complete capture of the same commit and data is reused unless you pass `--no-reuse` | if it has to capture |
| `compare --base <ref> --head <ref>` | Captures what is missing and writes the report to `.chipchop/comparisons/` (`--mode restyle\|flow-audit`, `--format json,html,markdown`) | if it has to capture |
| `ai resolve <id> --ref <ref>` | Answers one open question | never |

`--scenario <id>` picks the example data: a file of `.chipchop/fixtures/`. `--json` prints one JSON document on stdout; progress
and questions go to stderr. Exit codes: `0` correct, `1` failed, incomplete or with changes the mode does not accept, `2` wrong
arguments, `130` interrupted.

### Permissions

1. `--authorize`: run the commands shown. The answer only counts for those exact commands.
2. `--authorize-unisolated`: run them although this system cannot isolate them. They run as your user and could use the
   network and write to your folder. It is only asked after an isolated run turned out to be impossible.
3. `--authorize-ai`: send the text shown to your AI CLI.

In a terminal they are asked one by one. Without one (CI), the command stops and names the missing option.
Exploring never performs destructive actions such as deleting: they are left out of the result.
An isolated run is not a guarantee against malicious code: the install step can use the network.

### Open questions

A request without a simulated answer is blocked and listed with an id (`uk_…`). To answer it:

```bash
chip-chop ai resolve uk_… --ref develop --answer answer.json          # by hand, no AI
chip-chop ai resolve uk_… --ref develop --provider claude --max-calls 1  # shows the exact text and asks first
```

The answer of the AI is a proposal: it is only saved to `.chipchop/fixtures/` if you accept it (or pass `--save`).
`--accept-soft-limits` accepts that the provider may exceed the limits, `--max-cost-usd` needs a provider that reports cost,
and `--retry` asks again about code that was already asked.

## What has been tested

Honest list, as of v0.1:

- **Tested for real:** the end-to-end tests also pass in GitHub Actions with the real `pngjs`, `pixelmatch` and a clean `npm install`. They cover capture and compare on the bundled demo app with Chromium (restyle, and a new modal
  detected as added), the CLI commands, the local server (auth token, host check, report serving), schema
  validation, mock matching, AI argument building and the repair loop (with a fake CLI).
- **Not tested here:** the Claude CLI end to end (it was not signed in where this was built), the Copilot CLI
  (not installed; its flags follow its documentation and may need `extraArgs`), anything run on Windows beyond what CI covers (the Windows installer and
  self-update are only smoke-tested in CI), the nvm wrapper, and any real Angular/React app with the engine of this page. The v2 engine captures and compares `examples/angular-demo` and `examples/react-demo` in CI, and also installs, builds and explores Angular 5 and React 0.14. By hand, it did the same with one small app for each version of Angular (2 to 22) and React (0.14 to 19), and with one public app of each framework (Conduit). See [W9-FRAMEWORKS.md](reorientation/W9-FRAMEWORKS.md). An AngularJS 1.8 demo (`examples/angularjs-demo`: ngRoute with `#!` URLs, `$http` mocks, a form, modals) runs in CI next to the static one; it is a small app, not a real-world one. Those are exactly what your first run will show.

## Updates

chip-chop reads the GitHub releases of this repository. Two channels:

- `stable` («Solo estables», default): final releases only; release candidates (`-rc.N`) are ignored.
- `latest` («Últimas»): the newest version wins, whether it is a release candidate or a final release (a final `X.Y.Z` beats its own `-rc.N`). `all` is accepted as an old alias.

```bash
chip-chop update channel latest   # or: stable
chip-chop update --check          # exit code 10 when an update exists
chip-chop update                  # downloads the bundle for your OS (Linux, Windows, macOS) and runs its installer; the download is deleted afterwards
```

The local app has the same controls in the *Project* tab. The choice is stored in `~/.chipchop/settings.json`
(`%USERPROFILE%\.chipchop` on Windows). A release candidate is any version with a suffix, such as `0.2.0-rc.1`;
the release workflow marks it as a pre-release on GitHub automatically. Updating needs network access to
`api.github.com`; it has not been exercised against a real newer release yet (only the version logic is unit-tested).
