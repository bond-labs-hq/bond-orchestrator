# P0: spike de contenedor y conectividad. Resultado

> Histórico. En P3 (D19) el adjunto por SSH y herdr salieron de la imagen: la imagen vive
> ahora en `runner/` (con hc) y `run-spike.sh` se retiró; ver el historial de git.

- Plan: `bond-hub/docs/plans/2026-11-10-bond-app.md`, fase P0 (revisión del plan: hub `7b0646e`).
- Repo y rama: `bond-app`, `plan/bond-app-p0` (base `1b8a765`).
- Fecha: 2026-11-10. Ejecutado por: claude (Claude Code) en la máquina del usuario.
- Coste de la prueba real: **0 USD** (presupuesto: 1 USD). El agente usó el proveedor autohospedado `llamaswap` (coste 0 en su configuración); no hubo llamadas a APIs de pago.

## Veredicto: GO (P0 aceptada el 2026-11-10)

Los criterios 1 a 7 se cumplen con la red `host` y con la red `bridge` de Docker. Herdr
corre headless en el contenedor, el host se adjunta a su sesión por red local, un agente
real completa una tarea en un repo clonado y el token no se filtra.

Condiciones (cumplidas):

1. **Repetir con red `bridge`.** Hecho tras reiniciar en el kernel 7.3.3 (con `veth`):
   6/6 PASS, ver «Ejecución con red `bridge`» al final. Antes, el kernel en ejecución
   (7.3.1) no tenía sus módulos y Docker fallaba con `failed to add the host <=> sandbox
   pair interfaces: operation not supported`.
2. **Aceptar o cambiar P-D7 y P-D8.** El usuario rechazó P-D7 (API key de proveedor:
   contradice D7, credenciales sin API de pago) y aceptó P-D8 (token por stdin) y el
   adjunto por SSH. El login de suscripción dentro del contenedor queda para el criterio 9
   de P1; el criterio 3 de P0 se acepta con esa salvedad (usuario, 2026-11-10).

## Evidencia por criterio

Última ejecución completa: `SPIKE_NETWORK=host spike/run-spike.sh`, salida 0, run
`20261110T104049Z-2798193`, imagen `sha256:f3f00b50188a…c2b69`, código sin commitear sobre `1b8a765`
con estos ficheros (sha256): `Dockerfile c1ec826f…`, `entrypoint.sh 0d276e3f…`,
`healthcheck.sh 992d2cfc…`, `run-spike.sh 3acc8858…`, `spike-clone.sh d5572ea5…`.
Hubo tres ejecuciones completas en verde más; los tiempos varían dentro de los rangos de abajo.

| # | Criterio | Resultado | Evidencia |
| --- | --- | --- | --- |
| 1 | herdr en modo servidor, healthcheck < 2 s | verified | `herdr server` (PID 1, usuario `runner`) listo 385–972 ms después de `docker run`; `spike-health` (`herdr status server --json` con `"running":true`) responde en 60–63 ms; `HEALTHCHECK` de Docker en `healthy`. Versiones en el contenedor: herdr 0.9.3, bond 1.14.0, pi 1.5.1. |
| 2 | Adjunto desde el host por red local | verified | `herdr --remote spike` (SSH a `runner@127.0.0.1:<puerto>`, clave ed25519 del run): dentro del contenedor arranca `herdr remote-client-bridge`, el cliente informa `endpoint handshake succeeded generation=1 server_version=0.9.3` y el TUI del host pinta el panel del agente (`SPIKE_AGENT_EXIT=0`). La API también responde por SSH (`ssh spike 'herdr workspace list'`). El cliente se cierra con `timeout` (salida 124) porque no hay nadie al teclado. |
| 3 | Un agente se autentica y completa una tarea en el repo clonado | verified | pi 1.5.1, `--model llamaswap/flash-halogen`, API key del proveedor copiada por stdin (P-D7, propuesta). Se ejecuta en el panel `w1:p1` de herdr sobre el clon de `jmanuelcorral/bond-app`; crea `SPIKE_TASK.md` con `spike ok` en 2,3–3,0 s, sale con 0 y `git status --porcelain` da solo `?? SPIKE_TASK.md`. No se hizo commit ni push. |
| 4 | El token no aparece en inspect, logs ni sistema de ficheros (negativo) | verified | Coincidencias del token real: `docker inspect`=0, `docker logs`=0, `docker export` del contenedor=0, `docker save` de la imagen=0, `.git/config`=0, `/proc/*/environ`=0; 0 montajes. El token va de `gh auth token` por tubería al stdin de `docker exec -i … spike-clone` (P-D8, propuesta) y se busca con `grep -F -f <(gh auth token)`, sin que pase por argv ni por disco. |
| 5 | El contenedor se elimina y no queda nada del run en el host | verified | `docker rm -f -v`, contenedor ausente en `docker ps -a`, sin montajes ni volúmenes anónimos; el directorio del run (`$XDG_RUNTIME_DIR/bond-spike.XXXXXX`, en tmpfs: clave SSH, known_hosts, ssh_config, HOME/XDG/TMPDIR del cliente herdr) se borra; no aparecen ficheros nuevos `/tmp/herdr-remote-*`. Sin `TMPDIR` propio, el cliente dejaba `/tmp/herdr-remote-<pid>-spike-default.sock` al morir por señal: se detectó, se corrigió y el script ahora lo comprueba. |
| 6 | Un token inválido hace fallar el clon con un error claro y sin imprimirlo (negativo) | verified | Token falso `ghp_<36 hex aleatorios>`: `spike-clone` sale con 3 y escribe `spike-clone: ERROR: clone of https://github.com/jmanuelcorral/bond-app.git failed (exit 128): GitHub rejected the token or it has no access to the repo.` más la línea de git `Authentication failed`; el token falso no aparece en la salida y no queda `.git` en el destino. |
| 7 | Resultado registrado (go/no-go, tiempos, autenticación) | verified | Este fichero. |

Tiempos (rango de las cuatro ejecuciones en verde): arranque hasta healthy 0,39–0,97 s;
healthcheck 60–63 ms; clon ~1,1 s; tarea del agente 2,3–3,0 s; script completo ~30 s
(la mayor parte, `docker save` y `docker export` del criterio 4 y los 10 s del adjunto).

## Método de autenticación (propuesta para P-D7)

API key de proveedor, inyectada por run por stdin en el HOME del usuario `runner` del
contenedor (`~/.pi/agent/models.json`, modo 600), nunca en la imagen, en el entorno ni en
montajes. Probado con pi + `llamaswap` (la única credencial de agente con API key ya
disponible en esta máquina; no hay `ANTHROPIC_API_KEY`). No se probó el login de
suscripción de Claude: exigiría copiar los tokens OAuth de `~/.claude/.credentials.json`
al contenedor, que es lo que P-D7 quiere evitar. Para probar Claude con API key hace falta
que el usuario facilite una key; el script ya admite otro proveedor de pi
(`SPIKE_PI_PROVIDER`, `SPIKE_PI_MODEL`).

Decisiones registradas (resueltas por el usuario el 2026-11-10: P-D7 `rejected`, P-D8 y adjunto por SSH `accepted`):

- `docs/decisions/2026-11-10-p-d7-autenticar-el-agente-del-contenedor-con-api-key-de-proveedor-inyectada-por-stdin.md`
- `docs/decisions/2026-11-10-p-d8-el-token-de-github-llega-al-contenedor-por-stdin-de-docker-exec.md`
- `docs/decisions/2026-11-10-adjunto-a-la-sesion-de-herdr-del-contenedor-por-ssh-con-clave-efimera-por-run.md`

## Hallazgos para P1

- **No existe `herdr server --bind`.** La hipótesis de `bondv2` (websocket en `:8080`) es
  falsa en herdr 0.9.3: el servidor escucha solo en un socket Unix
  (`~/.config/herdr/herdr.sock`) y el adjunto remoto oficial es SSH (`herdr --remote`).
  Por eso la imagen lleva sshd (solo clave pública, solo `runner`, host keys por arranque).
- **Healthcheck:** `herdr status server --json` sale con 0 aunque el servidor no esté
  arriba; hay que comprobar `"running":true` (lo hace `spike-health`).
- **sshd sin PAM** rechaza cuentas bloqueadas (`!` en shadow): `runner` lleva `*`.
- **bond en npm:** el paquete es `@jmanuelcorral/bond`. En esta máquina `~/.npmrc` desvía el
  scope a GitHub Packages (404); la imagen fija `--registry=https://registry.npmjs.org/`.
- **Docker sin buildx** en esta máquina: la imagen se construye con el builder clásico
  (`DOCKER_BUILDKIT=0`), por eso el checksum de herdr va con `curl` + `sha256sum -c`.
- El adjunto con `herdr --remote` necesita aislar `HOME`, `XDG_*` y `TMPDIR` del cliente para
  no tocar `~/.ssh` ni `~/.config/herdr` del usuario ni dejar sockets en `/tmp`.

## Ficheros

- `spike/Dockerfile`: imagen runner. `node:22-bookworm-slim` fijada por digest, herdr
  v0.9.3 (binario de la release, sha256 verificado), `@jmanuelcorral/bond@1.14.0` y
  `@earendil-works/pi-coding-agent@1.5.1` desde npm, usuario `runner` (uid 10001), sshd.
- `spike/entrypoint.sh`: host keys por arranque, `authorized_keys` desde
  `SPIKE_AUTHORIZED_KEY` (clave pública), sshd, y `herdr server` en primer plano como `runner`.
- `spike/healthcheck.sh` (`spike-health`), `spike/spike-clone.sh` (`spike-clone`).
- `spike/run-spike.sh`: criterios 1 a 6 de principio a fin; limpia siempre al salir (`trap`).

## Comandos exactos

Desde la raíz de `bond-app`, con Docker, `gh` autenticado, `herdr`, `ssh`, `script` y `python3`:

```bash
# Imagen (el script la construye si falta; SPIKE_BUILD=1 fuerza)
DOCKER_BUILDKIT=0 docker build -q --network host -t bond-app-spike:p0 spike

# Spike completo, criterios 1-6 (red host por la limitación de esta máquina)
SPIKE_NETWORK=host spike/run-spike.sh          # salida 0, "SPIKE: all criteria 1-6 passed"

# Intento con red bridge (falla en esta máquina hasta reiniciar)
SPIKE_NETWORK=bridge spike/run-spike.sh        # salida 1: veth "operation not supported"

# Comprobación de restos tras las ejecuciones
ls /tmp/herdr-remote-* "$XDG_RUNTIME_DIR"/bond-spike.*   # sin coincidencias
docker ps -a --filter label=bond-spike=1 -q             # vacío

# Decisiones
bond decisions check                            # 3 decisiones sin errores (3 proposed)
```

Adjunto interactivo a mano (mientras corre un contenedor del spike), con la clave y el puerto del run:

```bash
herdr --remote ssh://runner@127.0.0.1:<puerto>   # con IdentityFile del run; ctrl+b q para salir
```

## Progreso de P0 (para la tabla del plan)

No se ha tocado el plan: vive en el checkout principal del hub (fuera de esta rama) y la
instrucción del equipo es no escribir en él desde la rama. Fila propuesta:

| Phase | Implementation | Verification | Review | Evidence |
| --- | --- | --- | --- | --- |
| P0 | implemented | passed | pending | `bond-app/spike/RESULTADO.md` (rama `plan/bond-app-p0`); `SPIKE_NETWORK=host spike/run-spike.sh` 6/6 PASS, 0 USD; red bridge no verificada (kernel sin `veth`); decisiones P-D7, P-D8 y adjunto SSH `proposed` |

Siguiente paso: revisión de P0 (pi · `flash-halogen`) y aceptación de las decisiones; repetir
con `SPIKE_NETWORK=bridge` tras reiniciar. P1 no empieza hasta esa revisión.

## Correcciones tras la revisión (2026-11-10)

Revisión de P0 (pi · `flash-halogen`): «aceptar con cambios». Corregido en esta rama:

- **El criterio 4 podía pasar sin mirar nada.** `count_token` imprime `0` con entrada vacía, y
  no se comprobaba si `docker inspect`, `docker export`, `docker save`, `docker logs` o la
  lectura de `.git/config` fallaban. Ahora `count_from` devuelve error si la fuente falla, y
  esa fuente cuenta como `ERR`, nunca como `0`: el criterio solo pasa con las seis fuentes
  leídas. Probado aparte: una fuente que falla y `docker inspect` de un contenedor
  inexistente dan `ERR` (antes, `0`).
- **Fallos mal atribuidos al agente en el criterio 3.** La copia de la config del proveedor,
  `herdr workspace create`, `herdr pane run` y `herdr pane wait-output` comprueban ya su
  salida, y cada fallo se informa como lo que es.
- **Bajas:** `spike-clone` borra el destino al fallar (solo si lo creó él); el comentario de
  `spike-clone.sh` ya no dice que el token nunca pasa por el entorno (vive en el entorno del
  proceso git durante el clon); la cabecera de `run-spike.sh` avisa de que `SPIKE_TOKEN_CMD`
  se ejecuta con `eval`.
- **Sin corregir:** la carrera al elegir puerto libre (ventana pequeña; P1 asignará puertos
  desde el orquestador), y el criterio 4 sigue buscando solo el token de GitHub (la
  credencial del agente la cubre el criterio 10 de P1).
- **Sin resolver en esta rama:** la propuesta P-D7 de autenticar con API key contradice D7
  (aceptada en el hub). Solo el usuario puede rechazarla o sustituirla.

Nueva ejecución con el código corregido: `SPIKE_BUILD=1 SPIKE_NETWORK=host spike/run-spike.sh`,
salida 0, run `20261110T113158Z-3178040`, imagen
`sha256:888ff01ac9ab8de8ea0fe5fd3aacbab9ebf1845544ff3d5d02a17395506fd102`. Criterios 1 a 6
PASS; el 4 con las seis fuentes leídas (`inspect=0 logs=0 container_fs=0 image=0
git_config=0 proc_environ=0; mounts=0`). Tiempos dentro de los rangos anteriores (healthy en
890 ms, healthcheck 62 ms, clon 1,1 s, agente 2,8 s). Sin contenedores sobrantes.

Ficheros probados (sha256 completos, iguales a los commiteados con esta corrección):

```
c1ec826f3412bc00f7888cab6fc59c34abb8e0d1430e1c5673eb183ac92e0afd  spike/Dockerfile
0d276e3ff6b650e4093a6e096c2f4d4ea1241c6703423832a906e4b9f27873eb  spike/entrypoint.sh
992d2cfcdc05630b74baa20b8f45ac5f83be1f256e10708426656c478bf057c4  spike/healthcheck.sh
de8c2efa14d6fcde3a58f8f39ff07dd8d88f634a5bd63c92648a3419d3e10332  spike/run-spike.sh
62f6d40f15b1455bcc52384614bf441a378ab0b71c656b5603267831d6691933  spike/spike-clone.sh
```

## Ejecución con red `bridge` (2026-11-10, tras reiniciar)

`SPIKE_NETWORK=bridge spike/run-spike.sh` desde esta rama (`76aefc9`), kernel
`7.3.3-1-cachyos`, salida 0, run `20261110T115152Z-6539`, imagen
`sha256:888ff01ac9ab8de8ea0fe5fd3aacbab9ebf1845544ff3d5d02a17395506fd102` (la misma de la
ejecución anterior). SSH publicado en `127.0.0.1:<puerto>` → `2222` del contenedor.

- C1 PASS: herdr listo 667 ms tras `docker run`, healthcheck 45 ms, Docker `healthy`.
- C2 PASS: `herdr --remote ssh://runner@127.0.0.1:<puerto>` adjunta por el puerto publicado.
- C3 PASS: pi (`llamaswap/flash-halogen`) escribe `SPIKE_TASK.md` en 2,4 s.
- C4 PASS: `inspect=0 logs=0 container_fs=0 image=0 git_config=0 proc_environ=0; mounts=0`.
- C5 PASS: contenedor y directorio del run eliminados; sin `/tmp/herdr-remote-*`.
- C6 PASS: token falso, clon con salida 3 y error claro, sin el token en la salida.

Coste: 0 USD. Tras la ejecución, `docker ps -a --filter label=bond-spike=1` vacío.
