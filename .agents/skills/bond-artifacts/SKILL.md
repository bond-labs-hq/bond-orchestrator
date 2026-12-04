---
name: bond-artifacts
description: Publicar reportes, capturas, logs y artefactos generados dentro del contenedor para verlos, imprimirlos o descargarlos desde el navegador del usuario vía bond-app. Úsalo cuando ejecutes tests que generen reportes (HTML, JUnit, cobertura, Playwright), crees resúmenes imprimibles o quieras entregar ficheros al usuario fuera de git.
---

# Publicar artefactos y reportes (`/workspace/artifacts`)

`bond-app` expone un visor web local para cada run que sirve los ficheros de **`/workspace/artifacts`** (sin publicar puertos en Docker ni ensuciar `git status` en `/workspace/repo` o `/workspace/hub`).

## Dónde guardar los artefactos

1. Crea el directorio si no existe:
   ```bash
   mkdir -p /workspace/artifacts
   ```
2. Copia o genera ahí tus reportes, organizados por subcarpeta si tienen recursos asociados (CSS, JS, imágenes):
   - Reporte HTML de Playwright / Vitest / Jest / pytest-html:
     `/workspace/artifacts/playwright-report/index.html`
   - Cobertura:
     `/workspace/artifacts/coverage/index.html`
   - Capturas, PDFs, CSVs o logs:
     `/workspace/artifacts/screenshots/error.png`, `/workspace/artifacts/test-results.xml`, `/workspace/artifacts/report.pdf`
3. Si solo tienes salida de texto o JSON y el usuario quiere **imprimirlo o leerlo cómodo**, genera un `/workspace/artifacts/report.html` limpio (autocontenido, con estilos `@media print` si aplica).

## Reglas importantes

- **Nunca guardes credenciales, tokens, `.env` ni secretos** en `/workspace/artifacts`.
- No muevas los artefactos dentro del repo git (`/workspace/repo` o `/workspace/hub`) salvo que la tarea pida explícitamente versionarlos.
- Cuando dejes reportes listos, indícale al usuario los ficheros creados en `/workspace/artifacts` y dile que puede abrirlos, imprimirlos o descargarlos desde **«Artefactos…»** en la sesión de Bond (`bond-app`).
