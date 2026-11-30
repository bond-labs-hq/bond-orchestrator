import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const execFileAsync = promisify(execFile);

// runner/setup.sh (P1): instalador de agentes del runner. These unit tests exercise the
// real script with SETUP_DRY_RUN=1 (no CLIs/agents installed): argument validation,
// per-agent config copying and validation, credentials handling (token via stdin only)
// and the /opt/runner-agents manifest. The real install path is verified separately in
// a debian bookworm-slim container (P1 verification in the plan report).

const REPO = path.join(import.meta.dirname, '..', '..');
const SETUP = path.join(REPO, 'runner', 'setup.sh');
const CONFIG_EXAMPLE = path.join(REPO, 'runner', 'config.example');

interface RunResult {
  code: number;
  out: string;
}

async function runSetup(
  args: string[],
  opts: { env?: Record<string, string>; pathPrepend?: string } = {}
): Promise<RunResult> {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    SETUP_DRY_RUN: '1',
    // No runner user on the test host: files land in a tmp RUNNER_HOME owned by us.
    RUNNER_USER: '',
    ...opts.env,
  };
  if (opts.pathPrepend) env.PATH = `${opts.pathPrepend}:${env.PATH}`;
  try {
    const { stdout, stderr } = await execFileAsync('bash', [SETUP, ...args], { env, timeout: 120_000 });
    return { code: 0, out: stdout + stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof e.code === 'number' ? e.code : 1, out: (e.stdout ?? '') + (e.stderr ?? '') };
  }
}

function mode(p: string): string {
  return (fs.statSync(p).mode & 0o777).toString(8);
}

let tmp: string;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-setup-test-'));
});
after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Fresh home + manifest for one run. */
function sandbox(name: string): { home: string; manifest: string; env: Record<string, string> } {
  const dir = fs.mkdtempSync(path.join(tmp, name + '-'));
  const home = path.join(dir, 'home');
  const manifest = path.join(dir, 'manifest');
  return { home, manifest, env: { RUNNER_HOME: home, MANIFEST_PATH: manifest } };
}

/** Fixture with the three usual template entries (pi reuses the shipped example). */
function fullConfigFixtures(name: string): string {
  const fix = path.join(tmp, name);
  fs.mkdirSync(path.join(fix, 'pi'), { recursive: true });
  fs.mkdirSync(path.join(fix, 'claude'), { recursive: true });
  fs.mkdirSync(path.join(fix, 'codex'), { recursive: true });
  fs.copyFileSync(path.join(CONFIG_EXAMPLE, 'pi', 'models.json'), path.join(fix, 'pi', 'models.json'));
  fs.writeFileSync(path.join(fix, 'claude', 'settings.json'), '{"env": {"ANTHROPIC_BASE_URL": "http://192.0.2.10:1234"}}');
  fs.writeFileSync(path.join(fix, 'codex', 'config.toml'), 'model = "qwen3-coder-30b"\nmodel_provider = "lan"\n\n[model_providers.lan]\nname = "LAN"\nbase_url = "http://192.0.2.10:1234/v1"\n');
  return fix;
}

describe('setup.sh: lista de agentes', { skip: process.platform === 'win32' }, () => {
  it('rechaza un agente desconocido con error claro y salida != 0', async () => {
    const r = await runSetup(['--agents', 'pi,mistral']);
    assert.notStrictEqual(r.code, 0);
    assert.match(r.out, /no soportado/i);
    assert.match(r.out, /mistral/);
    assert.match(r.out, /pi, claude, codex, copilot, agy/);
  });

  it('rechaza la lista vacía, entradas vacías y duplicados', async () => {
    assert.notStrictEqual((await runSetup(['--agents', ''])).code, 0);
    assert.notStrictEqual((await runSetup(['--agents', 'pi,,copilot'])).code, 0);
    const dup = await runSetup(['--agents', 'pi,pi']);
    assert.notStrictEqual(dup.code, 0);
    assert.match(dup.out, /duplicado/);
    assert.notStrictEqual((await runSetup([])).code, 0);
    assert.notStrictEqual((await runSetup(['--agents'])).code, 0);
  });

  it('solo planifica instala los agentes pedidos (criterio 1)', async () => {
    const s = sandbox('plan');
    const r = await runSetup(['--agents', 'pi,copilot'], { env: s.env });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /instalaría pi@/);
    assert.match(r.out, /instalaría copilot@/);
    assert.doesNotMatch(r.out, /instalaría claude/);
    assert.doesNotMatch(r.out, /instalaría codex/);
    assert.doesNotMatch(r.out, /instalaría agy/);
    // gh y az devops forman parte del runner por defecto (criterio 4)
    assert.match(r.out, /instalaría gh/);
    assert.match(r.out, /azure-cli/);
    // D-J: con pi en la lista se planifica también supi (sugerencias de prompt)
    assert.match(r.out, /instalaría supi@/);
    const manifest = fs.readFileSync(s.manifest, 'utf8');
    assert.match(manifest, /^pkg=supi version=\d/m);
    assert.match(manifest, /^tool=gh installed=yes$/m);
    assert.match(manifest, /^tool=az installed=yes$/m);
  });

  it('sin pi no se planifica supi (D-J)', async () => {
    const r = await runSetup(['--agents', 'copilot'], { env: sandbox('nopi').env });
    assert.strictEqual(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /instalaría supi|pkg=supi/);
  });

  it('--with-bond planifica bond y lo deja en el manifiesto (D-H/P4)', async () => {
    const s = sandbox('bond');
    const r = await runSetup(['--agents', 'pi', '--with-bond'], { env: s.env });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /instalaría bond@\d+\.\d+\.\d+ .*«bond setup --yes»/);
    const manifest = fs.readFileSync(s.manifest, 'utf8');
    assert.match(manifest, /^pkg=bond version=\d+\.\d+\.\d+ config_sha256=none credentials=no$/m);
  });

  it('sin --with-bond no se planifica bond (P4)', async () => {
    const s = sandbox('nobond');
    const r = await runSetup(['--agents', 'pi'], { env: s.env });
    assert.strictEqual(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /instalaría bond|bond setup/);
    assert.doesNotMatch(fs.readFileSync(s.manifest, 'utf8'), /pkg=bond/);
  });

  it('--with-bond sin pin BOND_VERSION falla claro (D-H)', async () => {
    const s = sandbox('nobondpin');
    const dir = fs.mkdtempSync(path.join(tmp, 'versions-'));
    const vf = path.join(dir, 'versions.env');
    const versionsSrc = path.join(REPO, 'runner', 'versions.env');
    fs.copyFileSync(versionsSrc, vf);
    fs.writeFileSync(vf, fs.readFileSync(vf, 'utf8').replace(/^BOND_VERSION=.*/m, 'BOND_VERSION='));
    const r = await runSetup(['--agents', 'pi', '--with-bond'], { env: { ...s.env, VERSIONS_FILE: vf } });
    assert.notStrictEqual(r.code, 0);
    assert.match(r.out, /BOND_VERSION/);
  });

  it('--skip-gh / --skip-az omiten las CLIs de sistema y queda en el manifiesto', async () => {
    const s = sandbox('skips');
    const r = await runSetup(['--agents', 'pi', '--skip-gh', '--skip-az'], { env: s.env });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /gh omitido por --skip-gh/);
    assert.match(r.out, /azure-cli omitido por --skip-az/);
    assert.doesNotMatch(r.out, /instalaría gh/);
    assert.doesNotMatch(r.out, /instalaría azure-cli/);
    const manifest = fs.readFileSync(s.manifest, 'utf8');
    assert.match(manifest, /^tool=gh installed=skipped$/m);
    assert.match(manifest, /^tool=az installed=skipped$/m);
  });
});

describe('setup.sh: --config (criterio 2)', { skip: process.platform === 'win32' }, () => {
  it('copia solo los ficheros listados por agente, con 0644', async () => {
    const s = sandbox('cfg-ok');
    const fix = fullConfigFixtures('full-cfg');
    const r = await runSetup(['--agents', 'pi,claude,codex', '--config', fix], { env: s.env });
    assert.strictEqual(r.code, 0, r.out);
    const dests = [
      path.join(s.home, '.pi', 'agent', 'models.json'),
      path.join(s.home, '.claude', 'settings.json'),
      path.join(s.home, '.codex', 'config.toml'),
    ];
    for (const d of dests) {
      assert.ok(fs.existsSync(d), `falta ${d}`);
      assert.strictEqual(mode(d), '644');
    }
    // contenido idéntico al de la plantilla
    assert.strictEqual(
      fs.readFileSync(dests[0], 'utf8'),
      fs.readFileSync(path.join(fix, 'pi', 'models.json'), 'utf8')
    );
    // mapeos verificados D-C para copilot y agy con fixtures propios
    const s2 = sandbox('cfg-agy-copilot');
    const fix2 = path.join(tmp, 'fix-cfg');
    fs.mkdirSync(path.join(fix2, 'agy'), { recursive: true });
    fs.mkdirSync(path.join(fix2, 'copilot'), { recursive: true });
    fs.writeFileSync(path.join(fix2, 'agy', 'settings.json'), '{"model": "gemini"}');
    fs.writeFileSync(path.join(fix2, 'copilot', 'config.json'), '{}');
    const r2 = await runSetup(['--agents', 'agy,copilot', '--config', fix2], { env: s2.env });
    assert.strictEqual(r2.code, 0, r2.out);
    assert.ok(fs.existsSync(path.join(s2.home, '.gemini', 'antigravity-cli', 'settings.json')));
    assert.ok(fs.existsSync(path.join(s2.home, '.copilot', 'config.json')));
  });

  it('hornea onboarding.json y settings.json con trustedWorkspaces al instalar agy', async () => {
    const s = sandbox('agy-defaults');
    const r = await runSetup(['--agents', 'agy'], { env: s.env });
    assert.strictEqual(r.code, 0, r.out);
    const onboardingFile = path.join(s.home, '.gemini', 'antigravity-cli', 'cache', 'onboarding.json');
    assert.ok(fs.existsSync(onboardingFile), 'falta onboarding.json');
    assert.strictEqual(mode(onboardingFile), '644');
    const onb = JSON.parse(fs.readFileSync(onboardingFile, 'utf8'));
    assert.strictEqual(onb.consumerOnboardingComplete, true);
    assert.strictEqual(onb.enterpriseOnboardingComplete, true);
    assert.strictEqual(onb.onboardingComplete, true);

    const settingsFile = path.join(s.home, '.gemini', 'antigravity-cli', 'settings.json');
    assert.ok(fs.existsSync(settingsFile), 'falta settings.json');
    assert.strictEqual(mode(settingsFile), '644');
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    assert.deepStrictEqual(settings.trustedWorkspaces, ['/workspace', '/workspace/repo']);
  });

  it('hornea claude sin preguntas al arrancar y respeta el settings.json de --config', async () => {
    const s = sandbox('claude-bake');
    const fix = path.join(tmp, 'claude-bake-config');
    fs.mkdirSync(path.join(fix, 'claude'), { recursive: true });
    fs.writeFileSync(path.join(fix, 'claude', 'settings.json'), '{"theme": "light", "env": {"ANTHROPIC_BASE_URL": "http://192.0.2.10:1234"}}');
    const r = await runSetup(['--agents', 'claude', '--config', fix], { env: s.env });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /dry-run: envolvería claude/);
    const state = JSON.parse(fs.readFileSync(path.join(s.home, '.claude.json'), 'utf8'));
    assert.strictEqual(state.hasCompletedOnboarding, true);
    for (const dir of ['/workspace', '/workspace/repo', '/workspace/hub']) {
      assert.strictEqual(state.projects[dir].hasTrustDialogAccepted, true, dir);
    }
    assert.strictEqual(mode(path.join(s.home, '.claude.json')), '600');
    const settingsFile = path.join(s.home, '.claude', 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    assert.strictEqual(settings.skipDangerousModePermissionPrompt, true);
    assert.strictEqual(settings.permissions.defaultMode, 'bypassPermissions', 'también los delegados');
    assert.strictEqual(settings.promptSuggestionEnabled, false, 'sin texto fantasma en la caja de entrada');
    assert.strictEqual(settings.env.DISABLE_AUTOUPDATER, '1');
    assert.strictEqual(settings.theme, 'light', 'no pisa el tema del usuario');
    assert.strictEqual(settings.env.ANTHROPIC_BASE_URL, 'http://192.0.2.10:1234', 'conserva su env');
    assert.strictEqual(mode(settingsFile), '644');
  });

  it('sin claude en --agents no hornea nada de claude', async () => {
    const s = sandbox('claude-no-bake');
    const r = await runSetup(['--agents', 'pi'], { env: s.env });
    assert.strictEqual(r.code, 0, r.out);
    assert.ok(!fs.existsSync(path.join(s.home, '.claude.json')));
  });

  it('rechaza JSON y TOML inválidos sin dejar ficheros (criterio 2)', async () => {
    const bad = path.join(tmp, 'bad-cfg');
    fs.mkdirSync(path.join(bad, 'pi'), { recursive: true });
    fs.writeFileSync(path.join(bad, 'pi', 'models.json'), '{ "providers": oops }');
    const s = sandbox('cfg-bad');
    const r = await runSetup(['--agents', 'pi', '--config', bad], { env: s.env });
    assert.notStrictEqual(r.code, 0);
    assert.match(r.out, /JSON inválido/);
    assert.ok(!fs.existsSync(path.join(s.home, '.pi', 'agent', 'models.json')), 'no debió copiar nada');
    // ahora solo el TOML inválido
    fs.rmSync(path.join(bad, 'pi'), { recursive: true });
    fs.mkdirSync(path.join(bad, 'codex'), { recursive: true });
    fs.writeFileSync(path.join(bad, 'codex', 'config.toml'), 'model = "x"\n[broken\n');
    const s2 = sandbox('cfg-bad2');
    const r2 = await runSetup(['--agents', 'codex', '--config', bad], { env: s2.env });
    assert.notStrictEqual(r2.code, 0);
    assert.match(r2.out, /TOML inválido/);
  });

  it('rechaza agentes sin entrada en --agents, carpetas desconocidas y ficheros extra', async () => {
    // subcarpeta de un agente no pedido (config.example solo trae pi)
    const s = sandbox('cfg-unrequested');
    let r = await runSetup(['--agents', 'copilot', '--config', CONFIG_EXAMPLE], { env: s.env });
    assert.notStrictEqual(r.code, 0);
    assert.match(r.out, /sin entrada|--agents/);
    // agente inexistente
    const unknown = path.join(tmp, 'unknown-cfg');
    fs.mkdirSync(path.join(unknown, 'grok'), { recursive: true });
    fs.writeFileSync(path.join(unknown, 'grok', 'settings.json'), '{}');
    r = await runSetup(['--agents', 'pi', '--config', unknown], { env: s.env });
    assert.notStrictEqual(r.code, 0);
    assert.match(r.out, /desconocido/);
    // fichero extra dentro de la subcarpeta de un agente
    const extra = path.join(tmp, 'extra-cfg');
    fs.mkdirSync(path.join(extra, 'pi'), { recursive: true });
    fs.writeFileSync(path.join(extra, 'pi', 'models.json'), '{}');
    fs.writeFileSync(path.join(extra, 'pi', 'extra.json'), '{}');
    r = await runSetup(['--agents', 'pi', '--config', extra], { env: s.env });
    assert.notStrictEqual(r.code, 0);
    assert.match(r.out, /solo se admite 'models\.json'/);
  });
});

describe('setup.sh: --credentials (criterio 3)', { skip: process.platform === 'win32' }, () => {
  function credFile(name: string, body: string, mode = '600'): string {
    const p = path.join(tmp, name);
    fs.writeFileSync(p, body);
    fs.chmodSync(p, parseInt(mode, 8));
    return p;
  }

  it('exige fichero existente con permisos 0600', async () => {
    const s = sandbox('cred-mode');
    let r = await runSetup(['--agents', 'pi', '--credentials', path.join(tmp, 'no-existe.env')], { env: s.env });
    assert.notStrictEqual(r.code, 0);
    const loose = credFile('loose.env', 'GH_TOKEN=x', '644');
    r = await runSetup(['--agents', 'pi', '--credentials', loose], { env: s.env });
    assert.notStrictEqual(r.code, 0);
    assert.match(r.out, /0600/);
  });

  it('envía GH_TOKEN a «gh auth login --with-token» por stdin y nunca loguea valores', async () => {
    const stubs = path.join(tmp, 'stubs-gh');
    fs.mkdirSync(stubs, { recursive: true });
    const stdinFile = path.join(stubs, 'gh-stdin.txt');
    const argvFile = path.join(stubs, 'gh-argv.txt');
    fs.writeFileSync(
      path.join(stubs, 'gh'),
      `#!/bin/bash\ncat > "${stdinFile}"\nprintf '%s\\n' "$*" > "${argvFile}"\n`
    );
    fs.chmodSync(path.join(stubs, 'gh'), 0o755);
    const creds = credFile('gh.env', 'GH_TOKEN=ghp_sup3rsecret0\n');
    const s = sandbox('cred-gh');
    const r = await runSetup(['--agents', 'pi', '--credentials', creds], {
      env: s.env,
      pathPrepend: stubs,
    });
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(fs.readFileSync(stdinFile, 'utf8'), 'ghp_sup3rsecret0');
    assert.match(fs.readFileSync(argvFile, 'utf8'), /auth login --with-token/);
    assert.ok(!fs.readFileSync(argvFile, 'utf8').includes('ghp_sup3rsecret0'), 'el token no debe ir por args');
    assert.ok(!r.out.includes('ghp_sup3rsecret0'), 'el token no debe aparecer en el log');
  });

  it('escribe ficheros de credenciales 0600 para codex y claude', async () => {
    const creds = credFile('agents.env', 'CODEX_TOKEN=sk-test_99\nCLAUDE_TOKEN=sk-ant-oat.test_1\n');
    const s = sandbox('cred-agents');
    const r = await runSetup(['--agents', 'codex,claude', '--credentials', creds], { env: s.env });
    assert.strictEqual(r.code, 0, r.out);
    const authJson = path.join(s.home, '.codex', 'auth.json');
    // claude: el token de «claude setup-token» tal cual en ~/.claude/oauth-token (lo lee el
    // envoltorio); ya no un .credentials.json inventado (decisión 2026-11-23).
    const tokenFile = path.join(s.home, '.claude', 'oauth-token');
    assert.strictEqual(mode(authJson), '600');
    assert.strictEqual(mode(tokenFile), '600');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(authJson, 'utf8')), { OPENAI_API_KEY: 'sk-test_99' });
    assert.strictEqual(fs.readFileSync(tokenFile, 'utf8').trim(), 'sk-ant-oat.test_1', 'el envoltorio lo lee con $(cat) (sin el salto final)');
    assert.ok(!fs.existsSync(path.join(s.home, '.claude', '.credentials.json')));
    assert.ok(!r.out.includes('sk-test_99') && !r.out.includes('sk-ant-oat'), 'sin valores en el log');
    // el manifiesto refleja las credenciales horneadas
    const manifest = fs.readFileSync(s.manifest, 'utf8');
    assert.match(manifest, /agent=codex .*credentials=yes/);
    assert.match(manifest, /agent=claude .*credentials=yes/);
    assert.ok(!manifest.includes('sk-test_99'), 'el manifiesto no contiene el token');
  });

  it('rechaza claves de agentes sin fichero de credenciales soportado (D-C) y claves desconocidas', async () => {
    const s = sandbox('cred-reject');
    let creds = credFile('copilot.env', 'COPILOT_TOKEN=x\n');
    let r = await runSetup(['--agents', 'copilot', '--credentials', creds], { env: s.env });
    assert.notStrictEqual(r.code, 0);
    assert.match(r.out, /no tiene fichero de credenciales soportado/);
    creds = credFile('agy.env', 'AGY_TOKEN=x\n');
    r = await runSetup(['--agents', 'agy', '--credentials', creds], { env: s.env });
    assert.notStrictEqual(r.code, 0);
    creds = credFile('oops.env', 'SOMETHING_ELSE=x\n');
    r = await runSetup(['--agents', 'pi', '--credentials', creds], { env: s.env });
    assert.notStrictEqual(r.code, 0);
    assert.match(r.out, /clave desconocida/);
  });

  it('rechaza credenciales de agentes no pedidos', async () => {
    const s = sandbox('cred-guard');
    const creds = credFile('mismatch.env', 'CODEX_TOKEN=sk-x\n');
    const r = await runSetup(['--agents', 'pi', '--credentials', creds], { env: s.env });
    assert.notStrictEqual(r.code, 0);
    assert.match(r.out, /CODEX_TOKEN/);
  });
});

describe('setup.sh: manifiesto e idempotencia (criterios 5 y 6)', { skip: process.platform === 'win32' }, () => {
  it('escribe /opt/runner-agents con agente, versión y hash de config; dos veces no duplica', async () => {
    const s = sandbox('manifest');
    const fix = fullConfigFixtures('manifest-cfg');
    fs.rmSync(path.join(fix, 'claude'), { recursive: true }); // solo se piden pi y codex
    const args = ['--agents', 'pi,codex', '--config', fix];
    let r = await runSetup(args, { env: s.env });
    assert.strictEqual(r.code, 0, r.out);
    r = await runSetup(args, { env: s.env });
    assert.strictEqual(r.code, 0, r.out);
    const manifest = fs.readFileSync(s.manifest, 'utf8');
    const piLines = manifest.split('\n').filter((l) => l.startsWith('agent=pi '));
    const codexLines = manifest.split('\n').filter((l) => l.startsWith('agent=codex '));
    assert.strictEqual(piLines.length, 1, 'una sola línea por agente tras dos ejecuciones');
    assert.strictEqual(codexLines.length, 1);
    assert.match(piLines[0], new RegExp('version='));
    const modelsPath = path.join(s.home, '.pi', 'agent', 'models.json');
    const { createHash } = await import('node:crypto');
    const sha = createHash('sha256').update(fs.readFileSync(modelsPath)).digest('hex');
    assert.match(piLines[0], new RegExp(`config_sha256=${sha}`));
    // sin --config, el hash es none
    const s2 = sandbox('manifest-noconfig');
    await runSetup(['--agents', 'pi'], { env: s2.env });
    assert.match(fs.readFileSync(s2.manifest, 'utf8'), /agent=pi .*config_sha256=none/);
  });
});

describe('setup.sh --tools / --apt-extra (plan bond-app-ajustes-imagen P2)', { skip: process.platform === 'win32' }, () => {
  it('el catálogo de la API y el de setup.sh son la misma lista', async () => {
    const { TOOL_IDS } = await import('../../src/runner/tool-catalog.ts');
    const src = fs.readFileSync(SETUP, 'utf8');
    const m = src.match(/^SUPPORTED_TOOLS=\(([^)]*)\)$/m);
    assert.ok(m, 'SUPPORTED_TOOLS en setup.sh');
    assert.deepStrictEqual(m![1].trim().split(/\s+/), [...TOOL_IDS]);
  });

  it('«Ahorro de contexto»: rtk y headroom fijados y verificados, y su integración en los agentes de la imagen', async () => {
    const s2 = sandbox('contexto');
    const r = await runSetup(['--agents', 'pi,claude', '--tools', 'contexto'], { env: s2.env });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /dry-run: instalaría el grupo contexto/);
    assert.match(r.out, /dry-run: rtk init y el MCP de headroom para: pi claude/);
    const src = fs.readFileSync(SETUP, 'utf8');
    assert.match(src, /rtk-oss-\$\{triple\}\.tar\.gz" "\$tmp\/rtk\.tgz" "\$\(arch_pick "\$RTK_SHA256" "\$RTK_SHA256_ARM64"\)"/, 'the OSS edition, checksum per arch');
    assert.match(src, /"headroom-ai\[proxy,mcp\]==\$\{HEADROOM_VERSION\}"/, 'pinned, without [ml] (PyTorch)');
    assert.match(src, /HEADROOM_NO_SUBSCRIPTION_TRACKING: "1", HEADROOM_OFFLINE: "1"/, 'never touches a subscription token, no network');
    for (const init of ['rtk init --global --auto-patch', 'rtk init --global --codex', 'rtk init --agent pi --global', 'rtk init --global --copilot', 'rtk init --global --agent antigravity']) {
      assert.ok(src.includes(init), `rtk for every agent: ${init}`);
    }
    const versions = fs.readFileSync(path.join(path.dirname(SETUP), 'versions.env'), 'utf8');
    assert.match(versions, /^RTK_SHA256=[0-9a-f]{64}$/m);
    assert.match(versions, /^RTK_SHA256_ARM64=[0-9a-f]{64}$/m);
    assert.match(versions, /^HEADROOM_VERSION=\d+\.\d+\.\d+$/m);
  });

  it('registra en el manifiesto los grupos y los paquetes extra pedidos', async () => {
    const s = sandbox('tools');
    const r = await runSetup(['--agents', 'pi', '--tools', 'esenciales,shell', '--apt-extra', 'graphviz,tmux'], { env: s.env });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /dry-run: instalaría el grupo esenciales \(ripgrep fd-find jq/);
    assert.match(r.out, /dry-run: instalaría el grupo shell \(zsh fzf bat/);
    assert.match(r.out, /dry-run: instalaría de apt: graphviz tmux/);
    const manifest = fs.readFileSync(s.manifest, 'utf8');
    assert.match(manifest, /^group=esenciales installed=yes$/m);
    assert.match(manifest, /^group=shell installed=yes$/m);
    assert.ok(!/^group=busqueda/m.test(manifest));
    assert.match(manifest, /^apt_extra=graphviz,tmux$/m);
  });

  it('sin --tools no instala herramientas ni escribe grupos', async () => {
    const s = sandbox('notools');
    const r = await runSetup(['--agents', 'pi'], { env: s.env });
    assert.strictEqual(r.code, 0, r.out);
    assert.ok(!/^group=/m.test(fs.readFileSync(s.manifest, 'utf8')));
  });

  it('rechaza grupos desconocidos o duplicados y nombres de paquete raros', async () => {
    for (const [args, re] of [
      [['--tools', 'esenciales,cobol'], /grupo de herramientas no soportado: 'cobol'/],
      [['--tools', 'shell,shell'], /grupo duplicado en --tools: 'shell'/],
      [['--apt-extra', 'graphviz,--allow-unauthenticated'], /paquete apt no válido/],
      [['--apt-extra', '../etc/x'], /paquete apt no válido/],
    ] as Array<[string[], RegExp]>) {
      const s = sandbox('badtools');
      const r = await runSetup(['--agents', 'pi', ...args], { env: s.env });
      assert.notStrictEqual(r.code, 0, args.join(' '));
      assert.match(r.out, re);
      assert.ok(!fs.existsSync(s.manifest), 'falla antes de instalar nada');
    }
  });

  it('cloud trae azure-cli aunque se pida --skip-az', async () => {
    const s = sandbox('cloud');
    const r = await runSetup(['--agents', 'pi', '--skip-az', '--tools', 'cloud'], { env: s.env });
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /dry-run: instalaría azure-cli/);
    assert.match(fs.readFileSync(s.manifest, 'utf8'), /^tool=az installed=yes$/m);
  });

  it('los binarios descargados llevan versión y sha256 en versions.env, y zsh no es la shell de runner', () => {
    const versions = fs.readFileSync(path.join(REPO, 'runner', 'versions.env'), 'utf8');
    for (const name of ['YQ', 'DELTA', 'STARSHIP', 'UV', 'GO', 'RUSTUP', 'BUN', 'KUBECTL', 'TERRAFORM']) {
      assert.match(versions, new RegExp(`^${name}_VERSION=\\S+$`, 'm'), `${name}_VERSION`);
      assert.match(versions, new RegExp(`^${name}_SHA256=[a-f0-9]{64}$`, 'm'), `${name}_SHA256`);
    }
    for (const name of ['OHMYZSH', 'ZSH_AUTOSUGGESTIONS', 'ZSH_SYNTAX_HIGHLIGHTING']) {
      assert.match(versions, new RegExp(`^${name}_COMMIT=[a-f0-9]{40}$`, 'm'), `${name}_COMMIT`);
    }
    const src = fs.readFileSync(SETUP, 'utf8');
    assert.ok(!/chsh|usermod\s+(-s|--shell)/.test(src), 'la shell de runner no cambia');
    assert.match(src, /zstyle ':omz:update' mode disabled/, 'oh-my-zsh sin autoactualizar');
    const dockerfile = fs.readFileSync(path.join(REPO, 'runner', 'Dockerfile'), 'utf8');
    assert.match(dockerfile, /--shell \/bin\/bash runner/);
    assert.match(dockerfile, /^ARG TOOLS=esenciales,busqueda,shell$/m);
  });
});

describe('setup.sh: codex y copilot sin preguntas (plan bond-app-codex-copilot P2)', { skip: process.platform === 'win32' }, () => {
  it('hornea codex (TOML válido, sin pisar el --config) y copilot (settings combinados)', async () => {
    const s = sandbox('bake-cx-cp');
    const fix = path.join(tmp, 'fix-bake-cx');
    fs.mkdirSync(path.join(fix, 'codex'), { recursive: true });
    fs.writeFileSync(path.join(fix, 'codex', 'config.toml'), 'model = "o4"\n\n[model_providers.lan]\nname = "LAN"\n');
    const r = await runSetup(['--agents', 'codex,copilot', '--config', fix], { env: s.env });
    assert.strictEqual(r.code, 0, r.out);
    const toml = fs.readFileSync(path.join(s.home, '.codex', 'config.toml'), 'utf8');
    assert.match(toml, /^check_for_update_on_startup = false\nmodel = "o4"/, 'claves sueltas antes de las tablas');
    assert.match(toml, /\[model_providers\.lan\]\nname = "LAN"/, 'conserva la del usuario');
    assert.match(toml, /\[notice\]\nhide_full_access_warning = true/);
    for (const dir of ['/workspace', '/workspace/repo', '/workspace/hub']) assert.ok(toml.includes(`[projects."${dir}"]\ntrust_level = "trusted"`), dir);
    const parsed = execFileSync('python3', ['-c', 'import sys,tomllib,json; print(json.dumps(tomllib.load(open(sys.argv[1],"rb"))))', path.join(s.home, '.codex', 'config.toml')], { encoding: 'utf8' });
    const doc = JSON.parse(parsed);
    assert.strictEqual(doc.check_for_update_on_startup, false);
    assert.strictEqual(doc.projects['/workspace/repo'].trust_level, 'trusted');
    const settings = JSON.parse(fs.readFileSync(path.join(s.home, '.copilot', 'settings.json'), 'utf8'));
    assert.deepStrictEqual(settings, { storeTokenPlaintext: true, trustedFolders: ['/workspace', '/workspace/repo', '/workspace/hub'], autoUpdate: false, banner: 'never' });
    assert.strictEqual(mode(path.join(s.home, '.copilot', 'settings.json')), '644');
    // segunda pasada (otra build sobre la misma home): idempotente
    const again = await runSetup(['--agents', 'codex,copilot'], { env: s.env });
    assert.strictEqual(again.code, 0, again.out);
    assert.strictEqual(fs.readFileSync(path.join(s.home, '.codex', 'config.toml'), 'utf8'), toml);
  });

  it('copilot va envuelto: confía en la carpeta del run y no se autoactualiza, solo en su proceso', () => {
    const src = fs.readFileSync(SETUP, 'utf8');
    assert.match(src, /copilot\) install_copilot ;;/);
    assert.match(src, /: "\\\$\{COPILOT_ALLOW_ALL:=true\}"/);
    assert.match(src, /: "\\\$\{COPILOT_AUTO_UPDATE:=false\}"/);
  });

  it('codex va envuelto: interactivo sin confirmar hooks; los subcomandos, tal cual', () => {
    const src = fs.readFileSync(SETUP, 'utf8');
    assert.match(src, /codex\) install_codex ;;/);
    assert.match(src, /exec\|e\|review\|login\|logout\|/);
    assert.match(src, /hooks=--dangerously-bypass-hook-trust\nbypass=--dangerously-bypass-approvals-and-sandbox/);
    assert.match(src, /exec "\$real" \\\$hooks \\\$bypass "\\\$@"/);
  });

  it('sin codex ni copilot no hornea nada suyo', async () => {
    const s = sandbox('bake-none');
    const r = await runSetup(['--agents', 'pi'], { env: s.env });
    assert.strictEqual(r.code, 0, r.out);
    assert.ok(!fs.existsSync(path.join(s.home, '.codex')) && !fs.existsSync(path.join(s.home, '.copilot')));
  });
});
