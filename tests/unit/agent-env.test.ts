// Plan bond-app-azure-jira P0: credentials for the agents of the run as environment
// variables, through files the hc core's BASH_ENV script loads; never `docker -e`.
import { describe, it } from 'node:test';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentEnvFile, AGENT_ENV_SCRIPT_BODY, AGENT_VIA_SCRIPT_BODY } from '../../src/core/orchestrator.ts';
import { viaCommandFor, AGENT_VIA_SCRIPT } from '../../src/runner/hc-client.ts';

describe('credenciales para los agentes (plan bond-app-azure-jira P0)', { skip: process.platform === 'win32' }, () => {
  it('agentEnvFile: export con comillas simples seguras; nombres y valores validados', () => {
    const file = agentEnvFile('jira', { JIRA_URL: 'https://x.atlassian.net', JIRA_API_TOKEN: "a'b$c`d\\e" });
    assert.match(file, /^# bond-app: jira/);
    assert.ok(file.includes("export JIRA_URL='https://x.atlassian.net'"));
    // sourcing it in a real shell gives the exact value back, with nothing expanded
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-env-'));
    try {
      fs.writeFileSync(path.join(dir, 'f.env'), file);
      const out = execFileSync('bash', ['-c', `. "${dir}/f.env"; printf '%s' "$JIRA_API_TOKEN"`], { encoding: 'utf8' });
      assert.strictEqual(out, "a'b$c`d\\e");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.throws(() => agentEnvFile('jira', { 'bad-name': 'x' }), /Invalid variable name/);
    assert.throws(() => agentEnvFile('jira', { OK: 'a\nexport EVIL=1' }), /line breaks/);
    assert.throws(() => agentEnvFile('../x', { OK: 'a' }), /Invalid agent env source/);
  });

  it('el core de hc arranca cargando el script (una ruta, ningún secreto) y luego lo que manda hc', () => {
    const via = viaCommandFor('bond-app-run-1');
    assert.strictEqual(via, `docker exec -i -u runner -w /home/runner bond-app-run-1 ${AGENT_VIA_SCRIPT}`);
    assert.ok(!/['"]/.test(via), 'sin comillas en --via para no romper CreateProcess en Windows');
    assert.ok(!/TOKEN|PAT|KEY/.test(via));
    // the same wrapper script, run locally: loads agent-env.sh when present, works without it
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-via-'));
    try {
      const viaPath = path.join(home, 'via.sh');
      fs.writeFileSync(viaPath, AGENT_VIA_SCRIPT_BODY.replace(/\/home\/runner/g, home), { mode: 0o755 });
      const run = () => execFileSync(viaPath, ['printf "%s" "${FOO:-none}"'], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '', HOME: home } });
      assert.strictEqual(run(), 'none', 'sin script no falla');
      fs.mkdirSync(path.join(home, '.config', 'bond-app'), { recursive: true });
      fs.writeFileSync(path.join(home, '.config', 'bond-app', 'agent-env.sh'), "export FOO='bar'\n");
      assert.strictEqual(run(), 'bar');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('el script carga todos los .env de agent-env.d', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-home-'));
    try {
      const dir = path.join(home, '.config', 'bond-app');
      fs.mkdirSync(path.join(dir, 'agent-env.d'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'agent-env.sh'), AGENT_ENV_SCRIPT_BODY);
      fs.writeFileSync(path.join(dir, 'agent-env.d', 'a.env'), agentEnvFile('a', { ONE: '1' }));
      fs.writeFileSync(path.join(dir, 'agent-env.d', 'b.env'), agentEnvFile('b', { TWO: '2' }));
      const run = () => execFileSync('sh', ['-c', `. "${dir}/agent-env.sh"; printf "%s-%s" "$ONE" "$TWO"`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '', HOME: home } });
      assert.strictEqual(run(), '1-2');
      fs.rmSync(path.join(dir, 'agent-env.d'), { recursive: true });
      assert.strictEqual(run(), '-', 'sin .env no falla');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
