# Changelog

## Unreleased

## [v0.5.0](https://github.com/ElMaxter99/chip-chop/releases/tag/v0.5.0) - 2026-12-24
### Added
- **Motor v2, en pruebas y desactivado por defecto:** lee el código de una rama sin IA, abre la aplicación real con un backend simulado y compara dos ramas a partir de lo que ha visto. Se activa por proyecto con `engine: v2` en `.chipchop/config.yaml` y añade la pestaña **Explorar** (Demo, Vistas, Flujos y Comparación) y los comandos `analyze`, `demo`, `discover`, `snapshot`, `compare` y `ai resolve`. Pide permiso por separado para ejecutar los comandos del proyecto, para ejecutarlos sin aislar y para preguntar a la IA. Si no lo activas, todo sigue como antes.
- **Motor v2: todas las versiones de Angular (2 a 22) y de React (0.14 a 19):** ChipChop las instala, compila y recorre sin que nadie escriba una receta. Reconoce Angular CLI 1, Angular con servidor, React Router 1 a 3, `React.createClass`, webpack, Rspack, Rsbuild, Parcel, Bun y los submódulos de Git. Si el proyecto necesita un Node antiguo que no está en el equipo, lo descarga de nodejs.org solo para ese proyecto, dentro de `.chipchop/cache`.
- **Angular y React en el motor v2:** lee las rutas, acciones y peticiones de apps Angular (2 o posterior) y React (con React Router), sin IA, y las abre, captura y compara igual que las de AngularJS. Next.js y otros frameworks que dibujan en un servidor quedan fuera. El motor actual no cambia.

### Fixed
- **Actualizar desde Git Bash en Windows:** `chip-chop update` ya no falla con «tar exited with 128».
- El análisis AngularJS reconoce llamadas HTTP a través de dependencias de clase, configuraciones importadas y módulos RequireJS sencillos. Los archivos estáticos versionados dejan de aparecer como fixtures de API por defecto.
- **Detección de la versión de Node fijada por el proyecto.** Chip Chop busca la versión requerida en las instalaciones locales de nvm, fnm y Volta, y usa el npm de esa instalación aunque la terminal tenga otro Node activo.
- **Actualizar desde la app de escritorio:** en Windows, la versión nueva se instala y se abre sola; antes la app se cerraba y el instalador se quedaba esperando un clic. En Windows y con AppImage ya se puede pasar a una candidata: el botón fallaba con «Cannot find channel "rc.yml"».
- **Comparar después de actualizar:** si la versión nueva necesita otro Chromium, Chip Chop lo descarga solo antes de la primera captura. Antes, tras `chip-chop update`, la comparación fallaba con un mensaje en inglés. Si la descarga falla, se muestra el comando exacto para instalarlo.
- La comparación v2 detecta cambios de destino al guardar formularios cubiertos por mocks CRUD y muestra qué transiciones quedaron sin comprobar.
- **Motor v2:** arranca apps cuya página está en una subcarpeta y carga librerías de fuera de ella; reconoce rutas con parámetros de varios segmentos, como `/files/:rest*`; y al comparar aplica los umbrales de `compare` de `.chipchop/config.yaml`.
- El análisis AngularJS encuentra las rutas de ui-router cuando los estados se definen en un archivo y se registran en otro, como en la app de ejemplo oficial de ui-router.
- **Motor v2:** al guardar una respuesta con la demo abierta, la pregunta ya no puede volver a aparecer como pendiente por una consulta anterior que llega tarde.
- **Apps AngularJS reales:** el motor v2 abre las direcciones con el prefijo (`#!/` o `#/`) de la versión de AngularJS que se instala, no de la mínima declarada; reconoce rutas con texto fijo junto al parámetro, como `/@:username`; y al comparar ya no da por nuevo un error de consola cuya posición en el código solo ha cambiado.
- **Motor v2, Node antiguo:** si `engines` admite versiones separadas (`10.x || 16.x`), se elige una que `node-sass` también admita.
- **Motor v2 con apps reales de Angular y React:** se pulsan los enlaces y botones que juntan imagen o icono y texto, cambiar de versión de React o Angular ya no aparece como cambio en todas las páginas, se avisa cuando una página se captura con un error de JavaScript, y se señala la respuesta simulada que falta aunque dos peticiones se escriban en la misma línea.
- **Motor v2, recetas de Angular y React:** una app de webpack que compila fuera de su carpeta ya no recibe una receta equivocada, `node-sass` limita también la versión de Node que permite `engines`, y el Node antiguo se descarga también en Linux ARMv7.
- **Compilaciones guardadas del motor v2:** de una app estática solo se guarda la carpeta que se sirve, no sus dependencias instaladas. Ocupa mucho menos.

## [v0.4.19](https://github.com/ElMaxter99/chip-chop/releases/tag/v0.4.19) - 2026-12-09
### Added
- **Preparar y validar:** selecciona las dos ramas y autoriza una vez. Chip Chop prepara el catálogo, detecta los scripts de cada rama y comprueba su página de entrada. Si hay varias candidatas, puede consultar al proveedor de IA configurado.
- **Capturas comprobables y control de las tareas:** Chip Chop pide autorización para ejecutar comandos, comprueba la compatibilidad antes de comparar y conserva las capturas parciales al cancelar. El escáner incluye llamadas de red con URL dinámica y el proyecto ofrece revisar los mocks si el catálogo queda vacío.
- **Configuración inicial y progreso del proyecto:** Chip Chop propone el framework detectado para que puedas confirmarlo o corregirlo. Inicio muestra el estado de las tareas y puedes volver al proyecto para recuperar su registro y resultado.
- **Espacios de trabajo guiados:** guarda comparaciones separadas dentro de un proyecto, comprueba qué rama está desactualizada y continúa hasta el informe. Los informes anteriores conservan sus commits y los ajustes generales se editan en Configuración.

### Changed
- **Navegación común en todo el escritorio.** La barra superior mantiene Proyectos, IA, Ajustes y la versión dentro de cada espacio de trabajo. Debajo quedan los informes y la configuración del proyecto. Al volver a abrir un proyecto, recuperas el espacio de trabajo que estabas usando.
- **Navegación y configuración de IA:** las vistas muestran transiciones y un indicador con el logotipo durante las consultas. Cada etapa tiene su tarjeta con el proveedor, el modelo y su prueba. La detección de herramientas se ejecuta en segundo plano.
- **Proyectos más fáciles de identificar:** la cabecera muestra el nombre de la carpeta activa y deja la ruta completa como información al pasar el cursor. Inicio muestra cada proyecto en una tarjeta con un icono de carpeta.

### Fixed
- **Inicio más rápido y diagnóstico de IA más claro:** los proyectos se muestran sin esperar a Claude Code, Copilot u OpenAI Codex. La animación indica qué está cargando y las comprobaciones se muestran en la pantalla donde se necesitan. Si Copilot falla al generar un catálogo, el registro muestra el motivo que devuelva la herramienta.
- **Cabecera de Chip Chop:** Inicio y los proyectos muestran el mismo logotipo y nombre. Pulsa la marca para volver a la lista de proyectos.
- **Capturas con sesión y dimensiones en informes:** las cookies se aplican al dominio y a la ruta configurados. Los informes muestran el tamaño real de cada captura y cuentan como diferencias las áreas presentes en una sola imagen.
- **Títulos de flujo completados sin IA.** Si un flujo válido llega sin título, Chip Chop lo obtiene de su identificador durante la preparación, incluso cuando se ha agotado el presupuesto de reparación.
- **Salida estática:** Chip Chop detecta una página de entrada generada en una carpeta no estándar y muestra las páginas candidatas cuando necesita una ruta explícita.
- **Eliminar proyectos con confirmación.** Puedes borrar la carpeta `.chipchop`, los espacios guardados y las preferencias de ramas de un proyecto desde su tarjeta. El código y los ajustes globales se conservan. Los informes sin el HTML generado desaparecen de las listas.
- **Informes con capturas visibles y fallos explicados.** El informe muestra las imágenes de las ramas juntas y conserva la captura disponible cuando falla la otra. Chip Chop detecta capturas en blanco, indica errores de carga y recupera las rutas AngularJS registradas en el catálogo cuando un flujo generado usa la ruta sin fragmento.
- **Entorno de las capturas:** la configuración del proyecto permite elegir Node.js, los comandos de instalación y compilación y el servidor para todo el proyecto o para una rama. Chip Chop también reconoce `.nvmrc` y busca npm cuando falta en el PATH de escritorio.
- **Plantillas y rutas de AngularJS.** El servidor local aplica el prefijo detectado a las plantillas HTML del build. La captura corrige la navegación si la app reescribe una ruta del catálogo con un fragmento duplicado.
- **Recursos con prefijo de despliegue.** El servidor estático detecta las rutas de JavaScript y CSS declaradas en el HTML y resuelve sus prefijos cuando los archivos existen en el build o en un directorio correspondiente del proyecto. Así la captura puede abrir proyectos que en producción se sirven bajo una ruta como `/signup/`.
- **Salida estática de capturas:** la configuración antigua de http-server reconoce una carpeta de compilación con index.html y explica cómo resolver una salida ausente o ambigua.
- **Validación de capturas y consumo por etapa:** los builds estáticos pueden servirse desde Chip Chop, incluidas las configuraciones que usaban el comando estándar de http-server. Los fallos de arranque muestran el error del proceso y las etapas omitidas no reciben el consumo de otra etapa.

## [v0.4.18](https://github.com/ElMaxter99/chip-chop/releases/tag/v0.4.18) - 2026-11-29
### Changed
- **«Generar con IA» gasta mucho menos:** un análisis estático del código (sin IA) detecta rutas, modales y llamadas de red de AngularJS (ngRoute, ui-router, `$uibModal`/`$mdDialog`/ngDialog, `$http`/`$resource`; Angular y React de forma básica) y genera él mismo las páginas, un flujo por página y el esqueleto de mocks. La IA recibe una lista cerrada de ficheros (sin `node_modules`, `bower_components`, vendor ni minificados) y solo completa lo que el código no ve. Flujos y mocks se omiten si no hacen falta, y una etapa no se repite si nada cambió (`--force` la fuerza; `ai plan` enseña qué haría).

**Topes de consumo:** pasos máximos por etapa (Claude), AI credits por etapa (Copilot) y por generación, y coste máximo; los límites y el contexto mínimo (sin instrucciones personalizadas ni MCP) solo se pasan a tu CLI si su ayuda los documenta. Se valida tras cada etapa, la reparación no se reintenta si no cambia nada (por defecto 1 intento), un error informado con exit 0 corta la generación y se avisa si la IA no modificó nada. Con Copilot el asistente propone el modelo más barato de tu lista real en todas las etapas.

## [v0.4.17](https://github.com/ElMaxter99/chip-chop/releases/tag/v0.4.17) - 2026-11-27
### Fixed
- Chip-chop guarda la rama base y la rama a comparar por proyecto y recupera la selección al volver a abrirlo.
- La reparación por IA pasa los diagnósticos grandes en un archivo temporal para evitar errores de longitud del comando. Puedes ejecutar solo la reparación con `chip-chop ai run repair` y conservar el catálogo generado.

## [v0.4.16](https://github.com/ElMaxter99/chip-chop/releases/tag/v0.4.16) - 2026-11-26
### Fixed
- La vista Proyecto usa los mismos desplegables con buscador de ramas y etiquetas que Comparar.

## [v0.4.15](https://github.com/ElMaxter99/chip-chop/releases/tag/v0.4.15) - 2026-11-26
### Added
- Proyecto permite elegir las dos ramas del informe antes de generar con IA. Tras la generación, valida el catálogo con capturas reales de ambas ramas y muestra imágenes de muestra, fallos y cuántos pares se pueden comparar.

## [v0.4.13](https://github.com/ElMaxter99/chip-chop/releases/tag/v0.4.13) - 2026-11-26
### Changed
- Cuando un flujo o estado falla al capturar, el mensaje ahora indica qué paso era, qué selector esperaba y en qué URL se quedó la página, en vez de solo «Timeout exceeded».

## [v0.4.12](https://github.com/ElMaxter99/chip-chop/releases/tag/v0.4.12) - 2026-11-26
### Fixed
- Comparar: las ramas se eligen en un desplegable con buscador (también admite escribir una referencia), el progreso sale en un modal con «Ver detalle» como en Preparar la app, el logo de la cabecera ya no se pierde sobre el fondo oscuro, y si `npm ci` falla en la rama (lockfile ausente o desincronizado) se reintenta con `npm install`.
- **Consumo de Copilot más fiable:** ya no sale «0 tokens» cuando Copilot no desglosa tokens (se muestran solo los AI credits y premium requests que sí informa), un último checkpoint sin desglose ya no borra los tokens anteriores y las sumas se redondean (antes salía «2.6500000000000004 premium requests»).

## [v0.4.11](https://github.com/ElMaxter99/chip-chop/releases/tag/v0.4.11) - 2026-11-26
### Added
- **Generar con IA ya no es una caja negra:** al pulsar se abre una ventana con el progreso en vivo (qué etapa, qué lee y escribe la IA, tiempo) y una franja en la página con «Ver detalle»; se puede mandar a segundo plano. **Medición de consumo por etapa:** tras cada ejecución se muestra lo que informa tu herramienta (tokens y coste equivalente en Claude Code, AI credits y premium requests en Copilot, tokens en Codex) por etapa, la última ejecución y el acumulado, también en «Probar esta etapa». Se guarda en `.chipchop/ai-usage.jsonl` (ignorado por git). Nada se estima: si un CLI no informa algo, no se muestra. **Selector de modelo con buscador:** lista filtrable con teclado, cabecera «Cargando modelos…» mientras se leen y la opción de escribir el nombre exacto.

### Changed
- Claude Code se lanza con `--output-format stream-json --verbose`, Copilot con `--output-format json` (antes `-s`) y Codex con `--json`, para ver los pasos y medir el consumo. Los pasos salen como «lee x», «escribe y» en el registro.

## [v0.4.10](https://github.com/ElMaxter99/chip-chop/releases/tag/v0.4.10) - 2026-11-26
### Fixed
- **«Actualizar ahora» del aviso de versión nueva ahora actualiza de verdad** (antes solo cambiaba de pestaña): abre la misma ventana de progreso que el botón Actualizar. **Si `pkexec` no puede elevar permisos** (error «pkexec must be setuid root», típico al abrir la app desde la terminal de un editor en snap/flatpak) se abre una terminal para escribir la contraseña con `sudo` y la actualización continúa; si tampoco hay terminal, se deja el paquete descargado y se explica el comando.

## [v0.4.9](https://github.com/ElMaxter99/chip-chop/releases/tag/v0.4.9) - 2026-11-26
### Fixed
- **Las listas de modelos ya no van escritas a mano:** salen siempre de la herramienta. Copilot: de `copilot help` y `copilot help config`; Claude: de los alias que documenta `claude --help` y, con `ANTHROPIC_API_KEY`, de la API de Anthropic (`/v1/models`); Codex no publica lista. Si no se puede leer, solo se ofrece «Predeterminado» y «Otro…» con un aviso que lo explica, en vez de una lista que se queda atrás y falla (p. ej. un modelo que tu plan no tiene). Los modelos de la configuración básica solo se proponen si están en la lista real.

## [v0.4.8](https://github.com/ElMaxter99/chip-chop/releases/tag/v0.4.8) - 2026-11-26
### Fixed
- **«Probar esta etapa» explica por qué falla:** muestra lo que el programa escribió por stderr y, si la herramienta responde con su modelo por defecto pero no con el elegido, lo dice claramente («rechaza el modelo X») en vez de un error genérico.

## [v0.4.7](https://github.com/ElMaxter99/chip-chop/releases/tag/v0.4.7) - 2026-11-26
### Added
- **Pantalla de arranque con el logo animado:** la ventana aparece al instante y muestra qué está haciendo (preparando el entorno, cargando el motor, comprobando git, navegador y herramientas de IA) y, si tarda, avisa de que no se ha colgado. Además el arranque es más rápido: el PATH del usuario ya no bloquea la ventana y las comprobaciones se hacen a la vez. Los tiempos de cada fase salen en la consola (`[arranque]`).

### Fixed
- **Lista de modelos de Copilot completa:** si `copilot help` no la da entera, se muestran los modelos habituales (Claude, GPT, Gemini…) en lugar de solo «Auto»; la lectura de `copilot help` entiende más formatos (varias líneas, sin comillas).

## [v0.4.6](https://github.com/ElMaxter99/chip-chop/releases/tag/v0.4.6) - 2026-11-26
### Fixed
- **Actualizar en Linux (.deb/.rpm) sin salir de la app:** ahora se abre una ventana con el progreso (descargando, permisos, instalando, reiniciando), pide la contraseña de administrador con la ventana del sistema (polkit) y explica qué pasó si la cancelas o falla, con botón de reintentar. Al terminar chip-chop se cierra y se abre sola; ya no hay que cerrarla a mano. En Windows y AppImage se usa la misma ventana.

## [v0.4.5](https://github.com/ElMaxter99/chip-chop/releases/tag/v0.4.5) - 2026-11-25
### Added
- **Configuración inicial y control de la IA:** la primera vez la app descarga el navegador (con progreso) y deja la IA ya configurada con una configuración básica por herramienta (Claude, Copilot o Codex) en las cuatro etapas, que se puede cambiar. Los cambios en la pestaña IA se guardan solos con un aviso, al elegir herramienta se vuelven a buscar sus modelos (sin botón «Volver a buscar»), «Probar esta etapa» abre una ventana que muestra qué hace y el resultado, y si la herramienta o el modelo elegidos dejan de funcionar no se lanza la IA y se lleva al usuario a su configuración.

### Fixed
- **El icono de la app no se veía en Ubuntu:** el `.deb`, el `.rpm` y el AppImage solo llevaban un icono de 1024 px, que el lanzador y la barra de GNOME no usan. Ahora llevan todos los tamaños de 16 a 512 px.

## [v0.4.4](https://github.com/ElMaxter99/chip-chop/releases/tag/v0.4.4) - 2026-11-25
### Added
- **Funciones propias de una app de escritorio:** recuerda el tamaño y la posición de la ventana (y si estaba maximizada); avisa con una notificación del sistema cuando termina o falla una captura, comparación o generación con IA si la ventana no está al frente; se puede arrastrar la carpeta de una app sobre el Inicio para añadirla y abrirla; acepta la carpeta como argumento (`"Chip Chop.exe" C:\ruta\app`, también con la app ya abierta); y pregunta antes de cerrar si hay un trabajo en marcha.
- **IA: detección de herramientas, modelos en lista y Codex:** chip-chop encuentra Claude Code, Copilot y Codex aunque no estén en el PATH de la app (PATH del sistema en Windows, `~/.local/bin`, npm global, winget, nvm, shell de login), muestra dónde están, ofrece una lista de modelos por herramienta (la de Copilot se lee de `copilot help`) con «Otro…», y añade OpenAI Codex como proveedor (`codex exec`).

### Changed
- **Interfaz más cuidada:** pasos de «Preparar la app» alineados, cabecera en una sola fila, diálogos propios en vez de los del sistema con mensajes en español, panel de progreso al actualizar (fases, barra, tiempo y detalle), barras de desplazamiento con el estilo de la app y la app de escritorio sin barra de menú nativa en Windows y Linux (se muestra con Alt).
- **README completo con flujo, guía y capturas:** instalación por sistema, flujo de trabajo, guía paso a paso con capturas reales de la interfaz, canales de actualización, preguntas frecuentes y estado de pruebas. `npm run docs:check` vigila enlaces y capturas, y el workflow «Docs screenshots» las regenera.

## [v0.4.3](https://github.com/ElMaxter99/chip-chop/releases/tag/v0.4.3) - 2026-11-25
### Added
- **AngularJS: espera a que la app esté estable y demo propia:** antes de cada captura (y tras cada paso de un flujo) chip-chop espera a que AngularJS 1.x termine sus `$http`, plantillas de ruta y `$timeout` (máx. 5 s), así las cadenas `ngRoute` / `ui-router` no se capturan a medias en «Loading…». Las animaciones se congelan desde el primer pintado, no solo justo antes de la captura. Nueva demo `examples/angularjs-demo` (AngularJS 1.8 desde npm) con su `.chipchop/` y un e2e en CI.

### Changed
- **Pantalla de Inicio de la app de escritorio, más completa:** cada proyecto muestra su último informe (fecha, idéntico/cambios/fallos y nº de estados) con un botón «Ver informes»; los proyectos sin `.chipchop/` tienen un botón «Inicializar» (equivale a `chip-chop init`) que explica qué crea; estado vacío guiado en tres pasos; avisos claros si falta git (con cómo instalarlo según el sistema) o Claude/Copilot; un `ai.yaml` global mal escrito se explica en la pestaña IA en vez de dejarla vacía; accesibilidad (pestañas con roles ARIA y flechas, foco visible, enlace para saltar al contenido, `prefers-reduced-motion`).

### Fixed
- **Peticiones y mocks en apps AngularJS:** las plantillas (`templateUrl`) y otros ficheros estáticos pedidos por XHR del mismo origen ya no cuentan como peticiones de la app, así que mover una plantilla en un restyle no se marca como cambio estructural. Un `match.url` de mock escrito con origen (`https://api.ejemplo.com/v1/items`) ahora coincide igual que `/v1/items`.
- **Actualización probada de extremo a extremo y más segura:** `chip-chop update --check` ya no ignora `--channel` (ni, sin canal, instalaba en vez de solo comprobar); los instaladores (`install.sh`, `install.ps1`) copian a una carpeta nueva y la conmutan, de modo que un fallo o una carpeta ocupada en Windows no dejan la instalación rota; nuevo `CHIPCHOP_RELEASES_URL` (solo pruebas) y e2e `update.e2e.ts` con releases y paquetes falsos.

## [v0.4.2](https://github.com/ElMaxter99/chip-chop/releases/tag/v0.4.2) - 2026-11-25
### Added
- **Pantalla de Inicio en la app de escritorio:** al abrirla ya no pide una carpeta directamente, sino que muestra tus proyectos (añadir, abrir, quitar de la lista), la IA de partida para todos ellos (proveedor y modelo por etapa, guardado en `~/.chipchop/ai.yaml`) y los ajustes (versión, canal de actualización, estado del sistema). Dentro de un proyecto, «‹ Inicio» o Ctrl/⌘+H vuelven a ella.

### Fixed
- **La descarga del navegador de capturas ya no es un aviso suelto:** se muestra dentro de la ventana con una explicación, una animación y el progreso real, y ya no hace que la app se cierre sola al terminar (se cerraba al desaparecer la ventanita de aviso).

## [v0.4.1](https://github.com/ElMaxter99/chip-chop/releases/tag/v0.4.1) - 2026-11-25
### Fixed
- **La app de escritorio no arrancaba en Windows** («Package subpath './cli.js' is not defined by "exports"»): no localizaba el instalador de Chromium. Ahora lo localiza y la prueba automática del empaquetado comprueba ese paso.

## [v0.4.0](https://github.com/ElMaxter99/chip-chop/releases/tag/v0.4.0) - 2026-11-25
### Added
- **Instalables nativos como los de pdf-annotator:** la app local de chip-chop ahora también se publica como programa de escritorio (Electron), sin Node ni terminal: `.exe` para Windows, `.dmg` para macOS (sin validar en un Mac real) y AppImage / `.deb` / `.rpm` para Linux. Elige la carpeta del proyecto al abrirla (Archivo › Abrir proyecto), descarga Chromium la primera vez y se actualiza con los mismos canales «Solo estables» / «Últimas». Los paquetes `.tar.gz` / `.zip` para la terminal siguen publicándose.

## [v0.3.0](https://github.com/ElMaxter99/chip-chop/releases/tag/v0.3.0) - 2026-11-25
### Added
- **Flujo de versiones al estilo pdf-annotator:** changelog por ficheros, release en borrador con notas del CHANGELOG, candidatas `-rc.N` con la versión sacada de la etiqueta, canales «Solo estables» / «Últimas» y paquete para macOS (sin validar en un Mac real).

### Fixed
- **`chip-chop --version` imprimía la ayuda** en vez del número de versión; ahora imprime solo la versión (también `-v`).
