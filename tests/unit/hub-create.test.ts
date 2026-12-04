// «Nuevo hub» (menu Hubs): bond-app creates the hub's repo (or takes an empty one), then
// `bond hub init` + `bond hub add` in a throwaway container, commit and push.
import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  HUB_CREATE_SCRIPT,
  HUB_PUSH_SCRIPT,
  HubCreateError,
  CATALOG_CREATE_SCRIPT,
  HubCreator,
  bondConfigBranch,
  parseCatalogCreateInput,
  parseAlignment,
  parseHubCreateInput,
  type HubCreatorDeps,
  type HubJob,
} from '../../src/core/hub-create.ts';
import { GitHubClient } from '../../src/runner/github-client.ts';
import { AzureDevOpsClient } from '../../src/runner/azure-devops-client.ts';

const GH_TOKEN = 'ghp_' + 'x'.repeat(36);
const AZ_PAT = 'azpat' + 'y'.repeat(40);

describe('Nuevo hub: the request', () => {
  it('takes a name, a base, where the repo goes and the repos with their descriptions', () => {
    const input = parseHubCreateInput({
      name: 'tienda-hub',
      target: { kind: 'github', owner: 'acme' },
      repos: [
        { url: 'https://github.com/acme/front', base: 'develop', description: '  La web\n en React ' },
        { url: 'https://dev.azure.com/acme/Shop/_git/api' },
      ],
    });
    assert.strictEqual(input.base, 'main');
    assert.deepStrictEqual(input.target, { kind: 'github', owner: 'acme', repo: 'tienda-hub', private: true }, 'the repo takes the hub name, private by default');
    assert.deepStrictEqual(input.repos, [
      { url: 'https://github.com/acme/front', base: 'develop', description: 'La web en React' },
      { url: 'https://dev.azure.com/acme/Shop/_git/api', base: 'main' },
    ]);
  });

  it('accepts as it is the body the «Nuevo hub» form of Bond\'s bond-board sends', () => {
    // The form (bond-board's model.js, in the Bond repo) builds exactly this body; the
    // orchestrator must read it back unchanged.
    const body = {
      name: 'tienda', base: 'main', target: { kind: 'github', owner: 'acme', repo: 'tienda', private: true },
      repos: [{ url: 'https://github.com/acme/front', base: 'develop', description: 'la web en React' }, { url: 'https://dev.azure.com/acme/Shop/_git/api', base: 'main' }],
      align: true,
    };
    assert.deepStrictEqual(parseHubCreateInput(body), body, 'the same thing on both sides');
  });

  it('says what is wrong', () => {
    const bad = (body: Record<string, unknown>, re: RegExp) => assert.throws(() => parseHubCreateInput(body), (e: unknown) => e instanceof HubCreateError && re.test(e.message));
    bad({ name: '-x', target: { kind: 'existing', url: 'https://github.com/a/b' } }, /nombre del hub/);
    bad({ name: 'h', base: 'a..b', target: { kind: 'existing', url: 'https://github.com/a/b' } }, /Rama base/);
    bad({ name: 'h', target: { kind: 'existing', url: 'https://gitlab.com/a/b' } }, /URL del repo del hub/);
    bad({ name: 'h', target: { kind: 'github', owner: '' } }, /dueño/);
    bad({ name: 'h', target: { kind: 'azure', project: '' } }, /proyecto/);
    bad({ name: 'h', target: { kind: 'svn' } }, /target\.kind/);
    bad({ name: 'h', target: { kind: 'existing', url: 'https://github.com/a/b' }, repos: [{ url: 'https://github.com/a/x' }, { url: 'https://github.com/b/X.git' }] }, /Dos repos se llamarían 'x'/);
    bad({ name: 'h', target: { kind: 'existing', url: 'https://github.com/a/b' }, repos: [{ url: 'https://github.com/a/x', description: 'd'.repeat(201) }] }, /descripción/);
  });
});

describe('Nuevo hub: the repo on its host', () => {
  function fakeFetch(replies: Record<string, { status: number; body: unknown }>) {
    const calls: Array<{ method: string; url: string; body?: unknown; auth: string }> = [];
    const impl = async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
      calls.push({ method: init.method, url, body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers.Authorization });
      const key = Object.keys(replies).find((k) => `${init.method} ${url}`.startsWith(k));
      const r = key ? replies[key] : { status: 404, body: { message: 'Not Found' } };
      return { status: r.status, ok: r.status < 300, text: async () => JSON.stringify(r.body) } as unknown as Response;
    };
    return { calls, impl };
  }

  it('GitHub: an empty private repo under the user, or under an organization', async () => {
    const f = fakeFetch({
      'POST https://api.github.com/user/repos': { status: 201, body: { full_name: 'jose/hub' } },
      'POST https://api.github.com/orgs/acme/repos': { status: 201, body: { full_name: 'acme/hub' } },
      'GET https://api.github.com/user/orgs': { status: 200, body: [{ login: 'acme' }, { login: 'bad org' }] },
      'GET https://api.github.com/user': { status: 200, body: { login: 'jose' } },
    });
    const gh = new GitHubClient(f.impl as never);
    assert.deepStrictEqual(await gh.createRepo(GH_TOKEN, { owner: 'Jose', login: 'jose', name: 'hub', private: true }), { url: 'https://github.com/jose/hub.git', full_name: 'jose/hub' });
    assert.deepStrictEqual(f.calls[0].body, { name: 'hub', private: true, auto_init: false }, 'no README: the first commit is bond’s');
    assert.strictEqual((await gh.createRepo(GH_TOKEN, { owner: 'acme', login: 'jose', name: 'hub', private: false })).url, 'https://github.com/acme/hub.git');
    assert.strictEqual(f.calls[1].url, 'https://api.github.com/orgs/acme/repos');
    assert.deepStrictEqual(await gh.listOwners(GH_TOKEN), { login: 'jose', orgs: ['acme'] });
  });

  it('GitHub: says why it could not', async () => {
    const f = fakeFetch({ 'POST https://api.github.com/user/repos': { status: 422, body: { message: 'Repository creation failed.', errors: [{ message: 'name already exists on this account' }] } } });
    await assert.rejects(new GitHubClient(f.impl as never).createRepo(GH_TOKEN, { owner: 'jose', login: 'jose', name: 'hub', private: true }), /name already exists/);
  });

  it('«Usar uno vacío»: whether the picked repo has commits, on either host', async () => {
    const f = fakeFetch({
      'GET https://api.github.com/repos/a/empty/commits': { status: 409, body: { message: 'Git Repository is empty.' } },
      'GET https://api.github.com/repos/a/full/commits': { status: 200, body: [{ sha: 'x' }] },
      'GET https://dev.azure.com/o/P/_apis/git/repositories/empty/refs': { status: 200, body: { value: [] } },
      'GET https://dev.azure.com/o/P/_apis/git/repositories/full/refs': { status: 200, body: { value: [{ name: 'refs/heads/main' }] } },
    });
    const gh = new GitHubClient(f.impl as never);
    assert.strictEqual(await gh.isRepoEmpty(GH_TOKEN, 'a', 'empty'), true);
    assert.strictEqual(await gh.isRepoEmpty(GH_TOKEN, 'a', 'full'), false);
    await assert.rejects(gh.isRepoEmpty(GH_TOKEN, 'a', 'missing'), /Not Found/);
    const az = new AzureDevOpsClient(f.impl as never);
    assert.strictEqual(await az.isRepoEmpty(AZ_PAT, 'https://dev.azure.com/o/P/_git/empty'), true);
    assert.strictEqual(await az.isRepoEmpty(AZ_PAT, 'https://dev.azure.com/o/P/_git/full'), false);
  });

  it('finds another hub’s open config PR (only from the repo’s own branches)', async () => {
    const f = fakeFetch({
      'GET https://api.github.com/repos/a/r/pulls': { status: 200, body: [
        { html_url: 'https://github.com/a/r/pull/1', head: { ref: 'feature/x', repo: { full_name: 'a/r' } } },
        { html_url: 'https://github.com/a/r/pull/2', head: { ref: 'chore/bond-config-other', repo: { full_name: 'fork/r' } } },
        { html_url: 'https://github.com/a/r/pull/3', head: { ref: 'chore/bond-config-hub1', repo: { full_name: 'a/r' } } },
      ] },
      'GET https://dev.azure.com/o/P/_apis/git/repositories/r/pullrequests': { status: 200, body: { value: [{ pullRequestId: 9, sourceRefName: 'refs/heads/chore/bond-config-hub1' }] } },
    });
    assert.deepStrictEqual(await new GitHubClient(f.impl as never).findOpenPullRequestByHeadPrefix(GH_TOKEN, 'a', 'r', 'chore/bond-config-'), { url: 'https://github.com/a/r/pull/3', head: 'chore/bond-config-hub1' });
    const az = await new AzureDevOpsClient(f.impl as never).findActivePullRequestByHeadPrefix(AZ_PAT, 'https://dev.azure.com/o/P/_git/r', 'chore/bond-config-');
    assert.deepStrictEqual(az, { url: 'https://dev.azure.com/o/P/_git/r/pullrequest/9', head: 'chore/bond-config-hub1' });
  });

  it('Azure DevOps: a repo in a project of the organization', async () => {
    const f = fakeFetch({
      'GET https://dev.azure.com/acme/_apis/projects/My%20Shop?': { status: 200, body: { id: 'p-1' } },
      'POST https://dev.azure.com/acme/My%20Shop/_apis/git/repositories?': { status: 201, body: { id: 'r-1' } },
      'GET https://dev.azure.com/acme/_apis/projects?': { status: 200, body: { value: [{ name: 'Zeta' }, { name: 'My Shop' }] } },
    });
    const az = new AzureDevOpsClient(f.impl as never);
    assert.deepStrictEqual(await az.createRepository(AZ_PAT, 'https://dev.azure.com/acme', 'My Shop', 'hub'), { url: 'https://dev.azure.com/acme/My%20Shop/_git/hub' });
    assert.deepStrictEqual(f.calls[1].body, { name: 'hub', project: { id: 'p-1' } });
    assert.deepStrictEqual(await az.listProjects(AZ_PAT, 'https://dev.azure.com/acme'), ['My Shop', 'Zeta']);
    assert.ok(f.calls.every((c) => c.auth.startsWith('Basic ')), 'the PAT only in the header');
  });
});

/** A docker that records every call and answers the scripts like a container would. */
function fakeDocker(opts: { scriptExit?: number; scriptErr?: string; scriptOut?: string; hubToml?: string; pushExit?: number } = {}) {
  const calls: Array<{ kind: string; argv: string[]; stdin?: string; user?: string }> = [];
  const docker = {
    createAndStartContainer: async (o: { runId: string; network?: string }) => {
      calls.push({ kind: 'create', argv: [o.runId, o.network ?? ''] });
      return { containerId: 'c1', containerName: `bond-app-${o.runId}`, networkName: o.network ?? '' };
    },
    waitForHealthy: async () => true,
    injectStdin: async (_c: string, argv: string[], stdin: string, user?: string) => {
      calls.push({ kind: 'stdin', argv, stdin, user });
      return { stdout: '', stderr: '', exitCode: 0 };
    },
    exec: async (_c: string, argv: string[], user?: string) => {
      calls.push({ kind: 'exec', argv, user });
      if (argv.includes(HUB_CREATE_SCRIPT)) return { stdout: opts.scriptOut ?? '==> bond hub init\n', stderr: opts.scriptErr ?? '', exitCode: opts.scriptExit ?? 0 };
      if (argv.includes(HUB_PUSH_SCRIPT)) return { stdout: '', stderr: opts.pushExit ? `fatal: Authentication failed with ${GH_TOKEN}` : '', exitCode: opts.pushExit ?? 0 };
      if (argv.at(-1)?.endsWith('hub.toml')) return { stdout: opts.hubToml ?? '', stderr: '', exitCode: 0 };
      return { stdout: '', stderr: '', exitCode: 0 };
    },
    stopAndRemoveContainer: async (name: string) => {
      calls.push({ kind: 'remove', argv: [name] });
      return 0;
    },
  };
  return { calls, docker };
}

const HUB_TOML = [
  'name = "tienda"', 'base = "main"', '',
  '[repos.front]', 'url = "https://github.com/acme/front"', 'path = "repos/front"', 'base = "main"', 'link = "submodule"', '',
  '[repos.api]', 'url = "https://dev.azure.com/acme/Shop/_git/api"', 'path = "repos/api"', 'base = "main"', 'link = "submodule"', '',
].join('\n');

function creator(d: ReturnType<typeof fakeDocker>, extra: Partial<HubCreatorDeps> = {}) {
  const favorites: string[] = [];
  const created: unknown[] = [];
  const prsOpened: Array<{ url: string; head: string; base: string; title: string; body: string }> = [];
  const c = new HubCreator({
    docker: d.docker as never,
    image: 'bond-app-runner:test',
    createRepo: async (target) => {
      created.push(target);
      return 'https://github.com/acme/tienda.git';
    },
    tokenFor: (url) => (url.includes('github.com') ? GH_TOKEN : url.includes('dev.azure.com/acme/') ? AZ_PAT : null),
    identity: () => ({ name: 'Jose', email: 'jose@example.com' }),
    addFavorite: (url) => favorites.push(url),
    findBondConfigPr: async () => null,
    openPullRequest: async (url, pr) => {
      prsOpened.push({ url, ...pr });
      return `${url.replace(/\.git$/, '')}/pull/1`;
    },
    log: () => {},
    ...extra,
  });
  return { c, favorites, created, prsOpened };
}

async function finished(c: HubCreator, job: HubJob): Promise<HubJob> {
  for (let i = 0; i < 200; i++) {
    const j = c.get(job.id)!;
    if (j.state !== 'running') return j;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('job did not finish');
}

const INPUT = parseHubCreateInput({
  name: 'tienda',
  target: { kind: 'github', owner: 'acme', repo: 'tienda' },
  repos: [
    { url: 'https://github.com/acme/front', description: 'La web' },
    { url: 'https://dev.azure.com/acme/Shop/_git/api' },
  ],
});

describe('Nuevo hub: the job', () => {
  it('creates the repo, runs bond in a throwaway container, pushes and adds the hub to favorites', async () => {
    const d = fakeDocker({ hubToml: HUB_TOML });
    const { c, favorites, created } = creator(d);
    const job = await finished(c, c.start(INPUT));
    assert.strictEqual(job.state, 'done', job.error ?? '');
    assert.strictEqual(job.hub_url, 'https://github.com/acme/tienda.git');
    assert.ok(job.created_repo);
    assert.deepStrictEqual(created, [{ kind: 'github', owner: 'acme', repo: 'tienda', private: true }]);
    assert.deepStrictEqual(favorites, ['https://github.com/acme/tienda.git']);
    assert.deepStrictEqual(d.calls[0].argv, ['hub-' + job.id, 'bridge'], 'network bridge, no network of its own');
    const setup = d.calls.find((x) => x.kind === 'stdin')!;
    assert.deepStrictEqual(JSON.parse(setup.stdin!).creds, [{ host: 'github.com', token: GH_TOKEN }, { host: 'dev.azure.com', token: AZ_PAT }], 'both hosts, on stdin');
    const execs = d.calls.filter((x) => x.kind === 'exec');
    assert.ok(execs.every((x) => x.user === 'runner'));
    const script = execs.find((x) => x.argv.includes(HUB_CREATE_SCRIPT))!.argv;
    assert.deepStrictEqual(script.slice(script.indexOf('bond-hub-create') + 1), [
      'https://github.com/acme/tienda.git', 'tienda', 'main', 'chore/bond-config-tienda',
      'https://github.com/acme/front', 'main', 'La web', '1',
      'https://dev.azure.com/acme/Shop/_git/api', 'main', '', '1',
    ]);
    for (const x of d.calls.filter((y) => y.kind !== 'stdin')) {
      assert.ok(!x.argv.join(' ').includes(GH_TOKEN) && !x.argv.join(' ').includes(AZ_PAT), 'no token in argv');
    }
    assert.strictEqual(d.calls.at(-1)!.kind, 'remove', 'the container goes at the end');
  });

  it('the repos without bond get a PR with its config to their base, once the hub is up', async () => {
    const d = fakeDocker({
      hubToml: HUB_TOML,
      scriptOut: '==> bond hub add https://github.com/acme/front (base develop)\nBOND_PR https://github.com/acme/front develop chore/bond-config-tienda-2\nBOND_NOPR https://dev.azure.com/acme/Shop/_git/api la config de bond no encaja en main\n',
    });
    const { c, prsOpened } = creator(d);
    const job = await finished(c, c.start(INPUT));
    assert.strictEqual(job.state, 'done', job.error ?? '');
    assert.strictEqual(prsOpened.length, 1);
    assert.deepStrictEqual([prsOpened[0].url, prsOpened[0].head, prsOpened[0].base], ['https://github.com/acme/front', 'chore/bond-config-tienda-2', 'develop'], 'the branch the script could push');
    assert.match(prsOpened[0].body, /`develop` como rama base: de ella salen los runs y a ella van sus PR/);
    assert.deepStrictEqual(job.prs, [{ repo: 'acme/front', url: 'https://github.com/acme/front/pull/1' }]);
    assert.deepStrictEqual(job.pr_problems, ['acme/Shop/api: la config de bond no encaja en main']);
    const pushAt = d.calls.findIndex((x) => x.argv.includes(HUB_PUSH_SCRIPT));
    assert.ok(pushAt > 0, 'the PRs come after the hub is pushed');
  });

  it('a repo shared with another hub whose config PR is still open: that PR is reused, no second one', async () => {
    const d = fakeDocker({ hubToml: HUB_TOML });
    const { c, prsOpened } = creator(d, {
      findBondConfigPr: async (url) => (url.includes('front') ? { url: 'https://github.com/acme/front/pull/7', head: 'chore/bond-config-otro' } : null),
    });
    const job = await finished(c, c.start(INPUT));
    assert.strictEqual(job.state, 'done', job.error ?? '');
    const script = d.calls.find((x) => x.argv.includes(HUB_CREATE_SCRIPT))!.argv;
    const rest = script.slice(script.indexOf('bond-hub-create') + 5);
    assert.deepStrictEqual([rest[3], rest[7]], ['0', '1'], 'front: no PR of its own; api: yes');
    assert.deepStrictEqual(job.prs, [{ repo: 'acme/front', url: 'https://github.com/acme/front/pull/7', reused: true }]);
    assert.strictEqual(prsOpened.length, 0);
  });

  it('the config branch is chore/bond-config-<hub>, a valid branch whatever the hub name', () => {
    assert.strictEqual(bondConfigBranch('tienda'), 'chore/bond-config-tienda');
    assert.strictEqual(bondConfigBranch('Mi.Hub..raro_'), 'chore/bond-config-mi-hub-raro_');
  });

  it('a catalog: the same job with bond catalog create, pushed on main, no repos and no PRs', async () => {
    const d = fakeDocker();
    const { c, prsOpened, favorites, created } = creator(d);
    const input = parseCatalogCreateInput({ name: 'equipo-skills', target: { kind: 'github', owner: 'acme' } });
    assert.deepStrictEqual([input.kind, input.repos, input.align], ['catalog', [], false]);
    const job = await finished(c, c.start(input));
    assert.strictEqual(job.state, 'done', job.error ?? '');
    assert.strictEqual(job.kind, 'catalog');
    assert.match(created[0] ? JSON.stringify(created[0]) : '', /"repo":"equipo-skills"/);
    const script = d.calls.find((x) => x.argv.includes(CATALOG_CREATE_SCRIPT))!.argv;
    assert.deepStrictEqual(script.slice(script.indexOf('bond-catalog-create') + 1), ['https://github.com/acme/tienda.git', 'equipo-skills']);
    const push = d.calls.find((x) => x.argv.includes(HUB_PUSH_SCRIPT))!.argv;
    assert.strictEqual(push.at(-1), 'main');
    assert.ok(!d.calls.some((x) => x.argv.includes(HUB_CREATE_SCRIPT)), 'no hub script');
    assert.deepStrictEqual([prsOpened.length, favorites.length], [0, 0], 'a catalog is not a ticket repo');
    assert.match(job.log.join('\n'), /bond catalog add https:\/\/github\.com\/acme\/tienda\.git/);
  });

  it('a repo that is not empty: says so, and the container still goes', async () => {
    const d = fakeDocker({ scriptExit: 20, scriptErr: 'el repo del hub no está vacío' });
    const { c } = creator(d);
    const job = await finished(c, c.start(parseHubCreateInput({ name: 'h', target: { kind: 'existing', url: 'https://github.com/acme/full' } })));
    assert.strictEqual(job.state, 'failed');
    assert.match(job.error!, /no está vacío: usa uno sin commits/);
    assert.doesNotMatch(job.error!, /ya está creado/, 'it did not create it');
    assert.strictEqual(d.calls.at(-1)!.kind, 'remove');
  });

  it('a repo bond did not add, or a failed push: nothing claims success, the token never shows', async () => {
    const d = fakeDocker({ hubToml: HUB_TOML.split('[repos.api]')[0] });
    const { c, favorites } = creator(d);
    const job = await finished(c, c.start(INPUT));
    assert.strictEqual(job.state, 'failed');
    assert.match(job.error!, /bond hub add no añadió acme\/Shop\/api/);
    assert.match(job.error!, /El repo https:\/\/github\.com\/acme\/tienda\.git ya está creado y vacío: reintenta con «Usar uno vacío»/);
    assert.ok(!d.calls.some((x) => x.argv.includes(HUB_PUSH_SCRIPT)), 'no push');
    assert.deepStrictEqual(favorites, []);

    const d2 = fakeDocker({ hubToml: HUB_TOML, pushExit: 128 });
    const { c: c2 } = creator(d2);
    const job2 = await finished(c2, c2.start(INPUT));
    assert.strictEqual(job2.state, 'failed');
    assert.match(job2.error!, /push: fatal: Authentication failed with \*\*\*/);
    assert.ok(!JSON.stringify(job2).includes(GH_TOKEN));
  });

  it('refuses at once without a credential for a repo, and one job at a time', () => {
    const { c } = creator(fakeDocker({ hubToml: HUB_TOML }));
    assert.throws(() => c.start(parseHubCreateInput({ name: 'h', target: { kind: 'existing', url: 'https://github.com/a/h' }, repos: [{ url: 'https://dev.azure.com/other/P/_git/x' }] })), /Sin credencial para other\/P\/x/);
    c.start(INPUT);
    assert.throws(() => c.start(INPUT), (e: unknown) => e instanceof HubCreateError && e.status === 409);
  });
});

// The script for real, with bond and local repos (file://) instead of a container.
const hasBond = spawnSync('bond', ['--version']).status === 0;

describe('Nuevo hub: the script with bond', { skip: hasBond ? false : 'bond is not installed' }, () => {
  it('gitflow: the hub goes to main and develop; each repo on its own base, pinned at the remote one; bond’s config waits in chore/bond-config-<hub> for its PR (a taken name gets -2)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-hub-create-'));
    const home = path.join(tmp, 'home');
    fs.mkdirSync(home);
    const env = {
      ...process.env,
      HOME: home,
      BOND_HOME: path.join(home, '.bond'),
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'protocol.file.allow',
      GIT_CONFIG_VALUE_0: 'always',
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
    };
    const git = (args: string[], cwd = tmp) => execFileSync('git', args, { cwd, env, encoding: 'utf8' });
    try {
      const heads: Record<string, string> = {};
      // front: gitflow (main by default, work on develop); back: main only.
      for (const r of ['front', 'back']) {
        git(['init', '-q', '--bare', '-b', 'main', `${r}.git`]);
        git(['clone', '-q', `${r}.git`, `w-${r}`]);
        const w = path.join(tmp, `w-${r}`);
        fs.writeFileSync(path.join(w, 'README.md'), `# ${r}\n`);
        git(['add', '.'], w);
        git(['commit', '-qm', 'init'], w);
        git(['push', '-q', 'origin', 'HEAD:main'], w);
        heads[`${r}/main`] = git(['rev-parse', 'HEAD'], w).trim();
        if (r === 'front') {
          fs.writeFileSync(path.join(w, 'dev.txt'), 'dev\n');
          git(['add', '.'], w);
          git(['commit', '-qm', 'dev work'], w);
          git(['push', '-q', 'origin', 'HEAD:develop'], w);
          heads['front/develop'] = git(['rev-parse', 'HEAD'], w).trim();
        }
      }
      git(['init', '-q', '--bare', '-b', 'main', 'hub.git']);
      const url = (r: string) => `file://${tmp}/${r}.git`;
      // back already has another hub's config branch: this one takes the next name.
      git(['push', '-q', 'origin', `${heads['back/main']}:refs/heads/chore/bond-config-tienda`], path.join(tmp, 'w-back'));
      const made = spawnSync('sh', ['-c', HUB_CREATE_SCRIPT, 'x', url('hub'), 'tienda', 'develop', 'chore/bond-config-tienda', url('front'), 'develop', 'La web en React', '1', url('back'), 'main', '', '1'], { env, encoding: 'utf8', timeout: 240_000 });
      assert.strictEqual(made.status, 0, made.stderr);
      const pushed = spawnSync('sh', ['-c', HUB_PUSH_SCRIPT, 'x', 'develop'], { env, encoding: 'utf8' });
      assert.strictEqual(pushed.status, 0, pushed.stderr);

      // Both repos had no bond: both wait in bond/config, each on its base.
      assert.deepStrictEqual(parseAlignment(made.stdout), { prs: [{ url: url('front'), base: 'develop', head: 'chore/bond-config-tienda' }, { url: url('back'), base: 'main', head: 'chore/bond-config-tienda-2' }], problems: [] });
      assert.strictEqual(git(['--git-dir', 'back.git', 'rev-parse', 'refs/heads/chore/bond-config-tienda']).trim(), heads['back/main'], 'the other hub’s branch untouched');
      const cfg = (r: string) => git(['--git-dir', `${r}.git`, 'rev-parse', `refs/heads/chore/bond-config-tienda${r === 'back' ? '-2' : ''}`]).trim();
      assert.strictEqual(git(['--git-dir', 'front.git', 'rev-parse', `${cfg('front')}^`]).trim(), heads['front/develop'], 'front’s config sits on develop');
      assert.strictEqual(git(['--git-dir', 'back.git', 'rev-parse', `${cfg('back')}^`]).trim(), heads['back/main']);
      assert.match(git(['--git-dir', 'front.git', 'diff', '--name-only', heads['front/develop'], cfg('front')]), /\.bond\/bond\.toml/);
      assert.strictEqual(git(['--git-dir', 'front.git', 'rev-parse', 'refs/heads/develop']).trim(), heads['front/develop'], 'nothing pushed to the base');

      // The hub: main and develop, the same commit; base develop; each repo pinned at its remote base.
      assert.strictEqual(git(['--git-dir', 'hub.git', 'rev-parse', 'main']).trim(), git(['--git-dir', 'hub.git', 'rev-parse', 'develop']).trim());
      git(['clone', '-q', '-b', 'develop', '--recurse-submodules', url('hub'), 'check']);
      const hubToml = fs.readFileSync(path.join(tmp, 'check', 'hub.toml'), 'utf8');
      assert.match(hubToml, /^base = "develop"/m);
      assert.match(hubToml, /\[repos\.front\][\s\S]*?base  = "develop"[\s\S]*?description = "La web en React"/);
      assert.match(hubToml, /\[repos\.back\][\s\S]*?base  = "main"/);
      assert.strictEqual(git(['rev-parse', 'HEAD'], path.join(tmp, 'check', 'repos', 'front')).trim(), heads['front/develop'], 'front pinned at develop, not main');
      assert.strictEqual(git(['rev-parse', 'HEAD'], path.join(tmp, 'check', 'repos', 'back')).trim(), heads['back/main']);
      assert.strictEqual(git(['status', '--porcelain'], path.join(home, 'hub-new')), '', 'everything committed');

      const again = spawnSync('sh', ['-c', HUB_CREATE_SCRIPT, 'x', url('hub'), 'otro', 'main', 'chore/bond-config-otro'], { env, encoding: 'utf8' });
      assert.strictEqual(again.status, 20, 'a repo with commits is refused');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('a catalog: catalog.toml with skills/, commands/ and mcps/, checked, committed and pushed on main', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-catalog-create-'));
    const env = { ...process.env, HOME: path.join(tmp, 'home'), BOND_HOME: path.join(tmp, 'home', '.bond'), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
    fs.mkdirSync(env.HOME);
    const git = (args: string[], cwd = tmp) => execFileSync('git', args, { cwd, env, encoding: 'utf8' });
    try {
      git(['init', '-q', '--bare', '-b', 'main', 'cat.git']);
      const made = spawnSync('sh', ['-c', CATALOG_CREATE_SCRIPT, 'x', `file://${tmp}/cat.git`, 'equipo-skills'], { env, encoding: 'utf8', timeout: 120_000 });
      assert.strictEqual(made.status, 0, made.stderr);
      const pushed = spawnSync('sh', ['-c', HUB_PUSH_SCRIPT, 'x', 'main'], { env, encoding: 'utf8' });
      assert.strictEqual(pushed.status, 0, pushed.stderr);
      const files = git(['--git-dir', 'cat.git', 'ls-tree', '-r', '--name-only', 'main']).split('\n').filter(Boolean).sort();
      assert.deepStrictEqual(files, ['catalog.toml', 'commands/README.md', 'mcps/README.md', 'skills/README.md']);
      assert.match(git(['--git-dir', 'cat.git', 'show', 'main:catalog.toml']), /^name = "equipo-skills"$/m);
      const again = spawnSync('sh', ['-c', CATALOG_CREATE_SCRIPT, 'x', `file://${tmp}/cat.git`, 'otro'], { env, encoding: 'utf8' });
      assert.strictEqual(again.status, 20, 'a repo with commits is refused');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('a base the repo does not have stops the hub, saying which', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-hub-nobase-'));
    const env = { ...process.env, HOME: path.join(tmp, 'home'), BOND_HOME: path.join(tmp, 'home', '.bond'), GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'protocol.file.allow', GIT_CONFIG_VALUE_0: 'always', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
    fs.mkdirSync(env.HOME);
    const git = (args: string[], cwd = tmp) => execFileSync('git', args, { cwd, env, encoding: 'utf8' });
    try {
      git(['init', '-q', '--bare', '-b', 'main', 'a.git']);
      git(['clone', '-q', 'a.git', 'w']);
      fs.writeFileSync(path.join(tmp, 'w', 'x'), 'x');
      git(['add', '.'], path.join(tmp, 'w'));
      git(['commit', '-qm', 'i'], path.join(tmp, 'w'));
      git(['push', '-q', 'origin', 'HEAD:main'], path.join(tmp, 'w'));
      git(['init', '-q', '--bare', '-b', 'main', 'hub.git']);
      const r = spawnSync('sh', ['-c', HUB_CREATE_SCRIPT, 'x', `file://${tmp}/hub.git`, 'h', 'main', 'chore/bond-config-h', `file://${tmp}/a.git`, 'develop', '', '1'], { env, encoding: 'utf8', timeout: 240_000 });
      assert.notStrictEqual(r.status, 0);
      assert.match(r.stderr, /no tiene la rama develop/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
