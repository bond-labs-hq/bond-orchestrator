// Issue #4 (P2): «Login de Azure» on a ticket: the field (off by default) and its subscription,
// the block before launch without a usable session, and the session in the run (az's files
// in /home/runner/.azure, 0600, as runner, by stdin; never in arguments).
import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase } from '../../src/db/database.ts';
import { TicketRepository } from '../../src/db/ticket-repo.ts';
import { RunRepository } from '../../src/db/run-repo.ts';
import { EventRepository } from '../../src/db/event-repo.ts';
import { SettingsRepository } from '../../src/db/settings-repo.ts';
import { EventBus } from '../../src/sse/event-bus.ts';
import { DockerClient, type ContainerStartOptions, type ContainerInfo } from '../../src/runner/docker-client.ts';
import { Orchestrator, azureProfileWithDefault } from '../../src/core/orchestrator.ts';
import { loadConfig } from '../../src/config.ts';
import { FakeHcClient } from '../helpers/fake-hc.ts';
import type { RunnerImageInfo } from '../../src/types.ts';

const SUB_A = '11111111-1111-1111-1111-111111111111';
const SUB_B = '22222222-2222-2222-2222-222222222222';
const PROFILE = JSON.stringify({
  subscriptions: [
    { id: SUB_A, name: 'Dev', user: { name: 'ana@contoso.com' }, isDefault: true, tenantId: 't' },
    { id: SUB_B, name: 'Prod', user: { name: 'ana@contoso.com' }, isDefault: false, tenantId: 't' },
  ],
});
const MSAL = JSON.stringify({ RefreshToken: { k: { secret: 'rt-SECRET-1' } } });

class AzureDocker extends DockerClient {
  public image: RunnerImageInfo = { present: true, tools: [] };
  public started: ContainerStartOptions[] = [];
  public stdin: Array<{ command: string[]; input: string; user?: string }> = [];
  override async inspectRunnerImage(): Promise<RunnerImageInfo> { return this.image; }
  override async createNetwork(): Promise<string> { return 'net'; }
  override async createAndStartContainer(o: ContainerStartOptions): Promise<ContainerInfo> {
    this.started.push(o);
    throw new Error('stop here: only the launch decision matters');
  }
  override async injectStdin(_c: string, command: string[], input: string, user?: string) {
    this.stdin.push({ command, input, user });
    return { stdout: '', stderr: '', exitCode: 0 };
  }
}

function harness() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-azrun-test-'));
  const db = initDatabase(':memory:');
  const tickets = new TicketRepository(db);
  const settings = new SettingsRepository(db);
  const docker = new AzureDocker();
  const orch = new Orchestrator(tickets, new RunRepository(db), settings, new EventBus(new EventRepository(db)),
    docker, loadConfig({ dbPath: ':memory:', dataDir: tempDir }), async () => {}, new FakeHcClient() as any);
  return { tempDir, tickets, settings, docker, orch, done: () => fs.rmSync(tempDir, { recursive: true, force: true }) };
}

describe('«Login de Azure» on a ticket (issue #4 P2)', () => {
  it('the ticket keeps it (off by default) with a subscription GUID or none', () => {
    const h = harness();
    try {
      const plain = h.tickets.create({ title: 'a', repo_url: 'https://github.com/o/r.git' });
      assert.deepStrictEqual([plain.azure_login, plain.azure_subscription], [false, null]);
      const az = h.tickets.create({ title: 'b', repo_url: 'https://github.com/o/r.git', azure_login: true, azure_subscription: SUB_B });
      assert.deepStrictEqual([az.azure_login, az.azure_subscription], [true, SUB_B]);
      const off = h.tickets.update(az.id, { azure_login: false })!;
      assert.deepStrictEqual([off.azure_login, off.azure_subscription], [false, null], 'off forgets the subscription');
      assert.throws(() => h.tickets.create({ title: 'c', repo_url: 'https://github.com/o/r.git', azure_login: 'sí' as unknown as boolean }), /'azure_login' must be a boolean/);
      assert.throws(() => h.tickets.create({ title: 'd', repo_url: 'https://github.com/o/r.git', azure_login: true, azure_subscription: 'prod; rm -rf /' }), /GUID/);
    } finally {
      h.done();
    }
  });

  it('without a usable session the run is blocked before any container; with one it launches', async () => {
    const h = harness();
    try {
      const t = h.tickets.create({ title: 'az', repo_url: 'https://github.com/o/r.git', azure_login: true });
      const r1 = h.orch.createRun(t.id);
      const blocked = await h.orch.startRunForTest(r1.id, { skipClone: true });
      assert.strictEqual(blocked.state, 'blocked');
      assert.match(String(blocked.failure_reason), /no hay sesión: inicia sesión en Ajustes → Azure/);
      assert.strictEqual(h.docker.started.length, 0);

      h.settings.setAzureLogin({ version: 1, profile: PROFILE, msal: MSAL, subscription_id: SUB_A });
      const other = h.tickets.create({ title: 'az2', repo_url: 'https://github.com/o/r.git', azure_login: true, azure_subscription: '33333333-3333-3333-3333-333333333333' });
      const r2 = h.orch.createRun(other.id);
      assert.match(String((await h.orch.startRunForTest(r2.id, { skipClone: true })).failure_reason), /no es de la sesión/);

      h.orch.runRepo.update(r1.id, { state: 'failed' } as never);
      const r3 = h.orch.createRun(t.id);
      await h.orch.startRunForTest(r3.id, { skipClone: true }).catch(() => {});
      assert.strictEqual(h.docker.started.length, 1, 'with a session the container is created');
      assert.ok(!JSON.stringify(h.docker.started[0]).includes('SECRET'), 'nothing of the session in the container options');
    } finally {
      h.done();
    }
  });

  it('the session goes into the run by stdin, 0600, as runner, with the ticket’s subscription as default', async () => {
    const h = harness();
    try {
      h.settings.setAzureLogin({ version: 1, profile: PROFILE, msal: MSAL, subscription_id: SUB_A });
      const plain = h.tickets.create({ title: 'no', repo_url: 'https://github.com/o/r.git' });
      assert.strictEqual(await h.orch.injectAzureLogin('c', plain), false);
      assert.strictEqual(h.docker.stdin.length, 0, 'a ticket without the box gets nothing');

      const t = h.tickets.create({ title: 'az', repo_url: 'https://github.com/o/r.git', azure_login: true, azure_subscription: SUB_B });
      assert.strictEqual(await h.orch.injectAzureLogin('c', t), true);
      const byFile = Object.fromEntries(h.docker.stdin.map((c) => [/\.azure\/(\S+);/.exec(c.command[2])![1], c]));
      assert.deepStrictEqual(Object.keys(byFile).sort(), ['azureProfile.json', 'config', 'msal_token_cache.json']);
      for (const c of h.docker.stdin) {
        assert.strictEqual(c.user, 'runner');
        assert.match(c.command[2], /umask 077/);
        assert.match(c.command[2], /chmod 600/);
        assert.ok(!c.command.join(' ').includes('SECRET'), 'the token never goes in the arguments');
      }
      assert.strictEqual(byFile['msal_token_cache.json'].input, MSAL);
      const profile = JSON.parse(byFile['azureProfile.json'].input);
      assert.deepStrictEqual(profile.subscriptions.map((s: { id: string; isDefault: boolean }) => [s.id, s.isDefault]), [[SUB_A, false], [SUB_B, true]]);
      assert.match(byFile.config.input, /login_experience_v2 = off/);
    } finally {
      h.done();
    }
  });

  it('azureProfileWithDefault keeps the BOM out and every subscription', () => {
    const out = JSON.parse(azureProfileWithDefault('﻿' + PROFILE, SUB_B));
    assert.deepStrictEqual(out.subscriptions.map((s: { isDefault: boolean }) => s.isDefault), [false, true]);
  });

  it('the form sends it only when ticked, with the subscription when one was picked', async () => {
    const board: any = await import(path.join(import.meta.dirname, '..', '..', 'app', 'mods', 'bond-board', 'model.js'));
    const form = { title: 't', agent: 'pi', base: 'main', budget: '1', timeout: '0', mode: 'repo', repo: 'https://github.com/o/r.git' };
    assert.strictEqual(board.validateNewTicket(form).body.azure_login, undefined);
    assert.strictEqual(board.validateNewTicket({ ...form, azure_login: true }).body.azure_login, true);
    assert.strictEqual(board.validateNewTicket({ ...form, azure_login: true }).body.azure_subscription, undefined, 'the default of Ajustes');
    assert.strictEqual(board.validateNewTicket({ ...form, azure_login: true, azure_subscription: SUB_B }).body.azure_subscription, SUB_B);
    assert.strictEqual(board.validateNewTicket({ ...form, azure_login: false, azure_subscription: SUB_B }).body.azure_subscription, undefined);
  });
});

describe('hub teams take the agents the image really carries (not a pi-only default)', () => {
  it('codex is refused until the image says it carries it; BOND_APP_IMAGE_AGENTS still wins', () => {
    const prev = process.env.BOND_APP_IMAGE_AGENTS;
    delete process.env.BOND_APP_IMAGE_AGENTS;
    try {
      const tickets = new TicketRepository(initDatabase(':memory:'));
      const hub = { title: 'h', hub_url: 'https://github.com/o/hub.git', agent: 'codex' };
      assert.throws(() => tickets.create(hub), /The runner image has no codex \(it carries pi\)/);
      tickets.setImageAgents(['pi', 'claude', 'codex', 'bogus']);
      assert.strictEqual(tickets.create(hub).agent, 'codex');
      tickets.setImageAgents([]);
      assert.strictEqual(tickets.create({ ...hub, title: 'h2' }).agent, 'codex', 'an unreadable manifest keeps the last list');
      process.env.BOND_APP_IMAGE_AGENTS = 'pi';
      const pinned = new TicketRepository(initDatabase(':memory:'));
      pinned.setImageAgents(['pi', 'codex']);
      assert.throws(() => pinned.create(hub), /has no codex/, 'the variable wins when set');
    } finally {
      if (prev === undefined) delete process.env.BOND_APP_IMAGE_AGENTS;
      else process.env.BOND_APP_IMAGE_AGENTS = prev;
    }
  });
});

describe('«Login de Azure» in a new ticket: tenant and subscription among those the session sees', () => {
  it('groups subscriptions by tenant, defaults to the session’s, and a tenant pick narrows the subscriptions', async () => {
    const board: any = await import(path.join(import.meta.dirname, '..', '..', 'app', 'mods', 'bond-board', 'model.js'));
    const T1 = 'aaaaaaaa-0000-0000-0000-000000000001';
    const T2 = 'bbbbbbbb-0000-0000-0000-000000000002';
    const session = {
      configured: true,
      subscription: { id: SUB_B, name: 'Prod' },
      subscriptions: [
        { id: SUB_A, name: 'Dev', tenant_id: T1, tenant_name: 'Contoso' },
        { id: SUB_B, name: 'Prod', tenant_id: T1, tenant_name: 'Contoso' },
        { id: '33333333-3333-3333-3333-333333333333', name: 'Cliente', tenant_id: T2 },
      ],
    };
    const def = board.azureChoices(session);
    assert.deepStrictEqual(def.tenants, [{ id: T1, label: 'Contoso' }, { id: T2, label: 'tenant bbbbbbbb' }]);
    assert.deepStrictEqual([def.tenant, def.subscription, def.subs.length], [T1, SUB_B, 2], 'the session’s default');
    const other = board.azureChoices(session, T2);
    assert.deepStrictEqual([other.tenant, other.subscription, other.subs.map((x: any) => x.name)], [T2, '33333333-3333-3333-3333-333333333333', ['Cliente']]);
    assert.strictEqual(board.azureChoices(session, T1, SUB_A).subscription, SUB_A);
    assert.strictEqual(board.azureChoices(session, T2, SUB_A).subscription, '33333333-3333-3333-3333-333333333333', 'a subscription of another tenant is not kept');
    assert.deepStrictEqual(board.azureChoices({ configured: false }), { tenants: [], tenant: null, subs: [], subscription: null });
  });

  it('the session summary carries each subscription’s tenant name (from az’s profile)', async () => {
    const { azureLoginSummary } = await import('../../src/db/settings-repo.ts');
    const profile = JSON.stringify({ subscriptions: [
      { id: SUB_A, name: 'Dev', tenantId: 't1', tenantDisplayName: 'Contoso', isDefault: true, user: { name: 'a@b' } },
      { id: SUB_B, name: 'Prod', tenantId: 't2', tenantDefaultDomain: 'fabrikam.onmicrosoft.com', user: { name: 'a@b' } },
    ] });
    const s = azureLoginSummary(JSON.stringify({ version: 1, profile, msal: '{}', subscription_id: SUB_A }), '2026-11-27T10:00:00Z');
    assert.deepStrictEqual(s.subscriptions!.map((x) => x.tenant_name), ['Contoso', 'fabrikam.onmicrosoft.com']);
  });
});
