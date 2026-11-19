# runner/config.example — plantilla de config por agente para `setup.sh --config`

Config **sin secretos** (ni URLs con token, ni claves): los tokens viajan con
`--credentials` o, por defecto (opción A), se inyectan por stdin en cada run (D7/D8).

Carpeta: una subcarpeta por agente instalado, con un único fichero cada una
(`setup.sh` rechaza ficheros extra y agentes sin entrada en `--agents`):

| Agente  | Fichero         | Se instala en                                   |
| ------- | --------------- | ----------------------------------------------- |
| pi      | `models.json`   | `/home/runner/.pi/agent/models.json`            |
| claude  | `settings.json` | `/home/runner/.claude/settings.json`            |
| codex   | `config.toml`   | `/home/runner/.codex/config.toml`               |
| copilot | `config.json`   | `/home/runner/.copilot/config.json` (ver nota)  |
| agy     | `settings.json` | `/home/runner/.gemini/antigravity-cli/settings.json` |

Nota copilot/agy: el contenido lo define su CLI (verificado D-C); el script solo
valida el formato (JSON/TOML) y lo copia. Para `agy`, meter
`"modelProvider": "gemini"` en `settings.json` exige `GEMINI_API_KEY` en el
entorno al arrancar; no lo hornees si no vas a definir esa variable.

Esta plantilla trae el ejemplo pedido por el plan: un **provider LAN de pi**
(endpoint 192.0.2.10 — documentación RFC 5737; sustituir por tu IP real) con ids
de modelo de muestra y la clave vía `$LAN_API_KEY`, sin ficheros privados en el
repo. Las demás columnas de la tabla son mapeos soportados (verificados D-C); añade
subcarpetas para otros agentes instalados según necesites — si `--config` trae
una subcarpeta de un agente no pedido en `--agents`, `setup.sh` la rechaza.
