---
type: none
---
Motor v2: `captureRevision` usa por defecto el explorador de W4 (`PlaywrightExplorer`) y ya no falla con `no-explorer`; prueba e2e del pipeline público con ese explorador. La demo deja que quien la llama gestione Ctrl+C (Playwright ya no sale por su cuenta). Sin cambios visibles fuera de `engine: v2`.
