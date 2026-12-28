---
type: Fixed
---
**Reutilizar `node_modules` con proyectos antiguos:** ChipChop reutiliza también lo que instaló otra versión de Node y solo recompila los paquetes con código nativo. npm 6 ya no vuelve a descargar lo que instaló npm 7 o posterior. Si un registro privado rechaza el acceso, el error dice qué paquetes no encajan, y si falta la versión de Node del `.nvmrc`, dice cómo elegir otra.
