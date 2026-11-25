// Decision 2026-11-25 (git en el run): in a real runner container, the agent commits with the
// person's identity, the credential helper answers only for its host, and the pre-push hook
// lets only the run's branch through (fast-forward, not deleted, no .github/workflows).
// A local bare remote: no network, no real token. The container is removed afterwards.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { GIT_SETUP_COMMAND } from '../../src/core/delivery.ts';

const IMAGE = process.env.RUNNER_IMAGE || 'bond-app-runner:p5';
const C = `bond-gitsetup-it-${process.pid}`;
const hasImage = (() => {
  try { execFileSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore' }); return true; } catch { return false; }
})();
const sh = (cmd: string, input?: string) => spawnSync('docker', ['exec', '-i', '-u', 'runner', C, 'sh', '-c', cmd], { input, encoding: 'utf8' });

describe('Integration: git en el run (identidad, credenciales, pre-push)', { skip: !hasImage && `no ${IMAGE}` }, () => {
  before(() => {
    execFileSync('docker', ['run', '-d', '--rm', '--name', C, '--label', 'bond-app=true', '--label', 'bond-app-instance=test-gitsetup', '--entrypoint', 'sleep', IMAGE, '600']);
    const seed = sh('set -e; git config --global init.defaultBranch main; cd /tmp && git init -q --bare origin.git && git clone -q origin.git seed && cd seed && git -c user.name=s -c user.email=s@s commit -q --allow-empty -m init && git push -q origin main && cd /tmp && git clone -q origin.git repo && git -C repo checkout -q --no-track -B feat/x origin/main');
    assert.strictEqual(seed.status, 0, seed.stderr);
    const cfg = JSON.stringify({ name: 'Ana Pérez', email: 'ana@acme.test', branch: 'feat/x', repos: [{ dir: '/tmp/repo', base: 'main' }], creds: [{ host: 'dev.azure.com', token: 'FAKE-PAT-123' }] });
    const r = spawnSync('docker', ['exec', '-i', '-u', 'runner', C, ...GIT_SETUP_COMMAND], { input: cfg, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
  });
  after(() => { try { execFileSync('docker', ['rm', '-f', C], { stdio: 'ignore' }); } catch {} });

  it('el agente hace commit con la identidad de la persona y la rama no sigue a main', () => {
    assert.strictEqual(sh('cd /tmp/repo && echo a > a && git add a && git commit -q -m work && git log -1 --format="%an <%ae>"').stdout.trim(), 'Ana Pérez <ana@acme.test>');
    assert.notStrictEqual(sh('git -C /tmp/repo rev-parse --abbrev-ref @{u}').status, 0, 'sin upstream hacia la base');
  });

  it('el helper da el token solo a su host, y el fichero es 0600', () => {
    assert.match(sh('printf "protocol=https\\nhost=dev.azure.com\\n\\n" | git credential fill').stdout, /password=FAKE-PAT-123/);
    assert.notStrictEqual(sh('printf "protocol=https\\nhost=evil.com\\n\\n" | GIT_TERMINAL_PROMPT=0 git credential fill').status, 0);
    assert.strictEqual(sh('stat -c %a ~/.config/bond-app/git-credentials.d/dev.azure.com').stdout.trim(), '600');
  });

  it('pre-push: la rama del run sí; main, borrar, no fast-forward y .github/workflows no', () => {
    assert.strictEqual(sh('cd /tmp/repo && git push -q').status, 0);
    assert.match(sh('cd /tmp/repo && git push origin HEAD:main').stderr, /solo se hace push de su rama/);
    assert.match(sh('cd /tmp/repo && git push origin :feat/x').stderr, /no se borra/);
    assert.match(sh('cd /tmp/repo && git commit -q --amend -m rewritten && git push --force').stderr, /no es fast-forward/);
    assert.match(sh('cd /tmp/repo && git reset -q --hard origin/feat/x && mkdir -p .github/workflows && echo x > .github/workflows/ci.yml && git add -A && git commit -q -m wf && git push').stderr, /\.github\/workflows/);
  });
});
