---
type: Fixed
---
**Dependencias de registros privados (Font Awesome Pro y similares):** si el `.npmrc` del proyecto no está en Git, ChipChop lo usa al instalar cada rama; antes la instalación fallaba con `E401`. Se retira antes de compilar. Si el registro rechaza el acceso por otro motivo, el error lo dice y explica cómo comprobar el token.
