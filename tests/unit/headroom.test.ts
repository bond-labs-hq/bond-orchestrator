// «Comprimir contexto (headroom)»: only pi's own providers go through the proxy, never a
// subscription login; the proxy starts in the run and pi's models.json points at it.
import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { HEADROOM_ENV, HEADROOM_PROXY_SCRIPT, planHeadroomForPi } from '../../src/core/headroom.ts';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';

const models = (providers: Record<string, unknown>) => JSON.stringify({ providers });

describe('headroom: which pi providers go through the proxy', () => {
  it('an OpenAI-style server with its own API key: yes, its baseUrl points at its proxy', () => {
    const plan = planHeadroomForPi(models({
      llamaswap: { baseUrl: 'https://llamaswap.example.org/v1/', api: 'openai-completions', apiKey: 'k1', models: [{ id: 'q' }] },
      other: { baseUrl: 'http://10.0.0.5:8080/v1', api: 'openai-responses', apiKey: 'k2', models: [] },
    }))!;
    assert.deepStrictEqual(plan.proxies, [
      { provider: 'llamaswap', port: 8787, upstream: 'https://llamaswap.example.org/v1' },
      { provider: 'other', port: 8788, upstream: 'http://10.0.0.5:8080/v1' },
    ]);
    const out = JSON.parse(plan.modelsJson);
    assert.strictEqual(out.providers.llamaswap.baseUrl, 'http://127.0.0.1:8787/v1');
    assert.strictEqual(out.providers.llamaswap.apiKey, 'k1', 'the key stays: the proxy passes it through');
    assert.deepStrictEqual(out.providers.llamaswap.models, [{ id: 'q' }]);
  });

  it('anything else stays as it is, saying why', () => {
    const plan = planHeadroomForPi(models({
      anthropic: { baseUrl: 'https://api.anthropic.com', api: 'anthropic-messages', apiKey: 'k' },
      nokey: { baseUrl: 'https://x.example/v1', api: 'openai-completions' },
      local: { baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions', apiKey: 'k' },
      nourl: { api: 'openai-completions', apiKey: 'k' },
    }))!;
    assert.deepStrictEqual(plan.proxies, []);
    assert.deepStrictEqual(plan.skipped.map((s) => `${s.provider}: ${s.why}`), [
      'anthropic: API anthropic-messages', 'nokey: sin clave de API propia', 'local: ya es local', 'nourl: sin baseUrl',
    ]);
    assert.strictEqual(planHeadroomForPi('not json'), null);
  });

  it('headroom runs local: no telemetry, no network, never a subscription token', () => {
    assert.deepStrictEqual(HEADROOM_ENV, { HEADROOM_TELEMETRY: 'off', HEADROOM_BEACON: 'off', HEADROOM_NO_SUBSCRIPTION_TRACKING: '1', HEADROOM_OFFLINE: '1', DO_NOT_TRACK: '1' });
    assert.match(HEADROOM_PROXY_SCRIPT, /--host 127\.0\.0\.1 --port "\$port" --openai-api-url "\$upstream" --no-telemetry/);
  });
});

async function freePort(): Promise<number> {
  return new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)); }); });
}

describe('headroom: starting the proxy in the run', () => {
  it('starts it detached and waits for /health; a second start finds it up; without headroom it says so', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-headroom-'));
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    // A stand-in for `headroom proxy --port P`: answers 200 on any path, logs its arguments and environment.
    fs.writeFileSync(path.join(bin, 'headroom'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${dir}/args"; env | grep -E '^(HEADROOM|DO_NOT)' | sort >> "${dir}/env"; echo $$ > "${dir}/pid"\nexec node -e 'require("http").createServer((q,s)=>s.end("ok")).listen(Number(process.argv[1]),"127.0.0.1")' "$5"\n`, { mode: 0o755 });
    const port = await freePort();
    const env = { ...process.env, HOME: dir, PATH: `${bin}:${process.env.PATH}` };
    let pid = '';
    try {
      const first = spawnSync('sh', ['-c', HEADROOM_PROXY_SCRIPT, 'x', String(port), 'https://llm.example/v1'], { env, encoding: 'utf8', timeout: 70_000 });
      assert.strictEqual(first.status, 0, first.stderr);
      assert.match(fs.readFileSync(path.join(dir, 'args'), 'utf8'), new RegExp(`^proxy --host 127\\.0\\.0\\.1 --port ${port} --openai-api-url https://llm\\.example/v1 --no-telemetry$`, 'm'));
      assert.match(fs.readFileSync(path.join(dir, 'env'), 'utf8'), /HEADROOM_NO_SUBSCRIPTION_TRACKING=1/);
      const second = spawnSync('sh', ['-c', HEADROOM_PROXY_SCRIPT, 'x', String(port), 'https://llm.example/v1'], { env, encoding: 'utf8', timeout: 10_000 });
      assert.strictEqual(second.status, 0);
      assert.strictEqual(fs.readFileSync(path.join(dir, 'args'), 'utf8').trim().split('\n').length, 1, 'not started twice');
      pid = fs.readFileSync(path.join(dir, 'pid'), 'utf8').trim();
      const none = spawnSync('sh', ['-c', HEADROOM_PROXY_SCRIPT, 'x', '1', 'u'], { env: { ...process.env, HOME: dir, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
      assert.strictEqual(none.status, 30);
      assert.match(none.stderr, /Ahorro de contexto/);
    } finally {
      for (const p of pid.split('\n').filter(Boolean)) { try { process.kill(Number(p)); } catch {} }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('headroom: the ticket', () => {
  it('«Comprimir contexto» is off unless asked, and sticks', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-headroom-db-'));
    const repo = new TicketRepository(initDatabase(path.join(dir, 'db.sqlite')));
    const base = { title: 't', repo_url: 'https://github.com/o/r', base_branch: 'main', agent: 'pi', budget_usd: 1, timeout_minutes: 10 };
    assert.strictEqual(repo.create(base as never).compress_context, false);
    const on = repo.create({ ...base, compress_context: true } as never);
    assert.strictEqual(on.compress_context, true);
    assert.strictEqual(repo.update(on.id, { compress_context: false } as never)!.compress_context, false);
    assert.throws(() => repo.create({ ...base, compress_context: 1 } as never), /compress_context/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
