---
type: Added
---
**Preparar una rama sin reinstalar las dependencias:** si el `node_modules` de tu carpeta ya cumple el `package.json` y el lockfile de la rama, con la misma versión mayor de Node, ChipChop lo copia a la copia temporal en vez de descargarlo todo. Si no encaja, instala como antes y el registro dice por qué. Y si un registro privado responde `E401`, repite la instalación a partir de ese `node_modules`. Tu carpeta no cambia.
