import { expect, test } from 'bun:test';
import { join, resolve } from 'node:path';

const source = resolve(process.env.ARCHON_SOURCE ?? join(import.meta.dir, '../../Archon'));
const { checkForgeAccess, dispatchForge } = await import(
  join(source, 'packages/forge/src/dispatch.ts')
);
const { discoverPlugins } = await import(join(source, 'packages/forge/src/discovery.ts'));
const { checksRequestSchema } = await import(join(source, 'packages/forge/src/operations.ts'));
const pack = Bun.YAML.parse(
  await Bun.file(join(source, '.archon/workflows/sdlc/.pack/pack.yaml')).text(),
);
const operations = pack.forge.operations;
const executable = join(
  import.meta.dir,
  '../dist/archon-forge-gitlab' + (process.platform === 'win32' ? '.exe' : ''),
);

function options(host, origin, token) {
  return {
    config: {
      scanPath: false,
      hosts: {
        [host]: {
          plugin: 'gitlab',
          command: executable,
          args: ['--host', host, ...(origin ? ['--api-origin', origin] : [])],
        },
      },
    },
    env: token ? { GITLAB_TOKEN: token } : {},
    sleep: async () => {},
  };
}

test('compiled executable satisfies the Archon host handshake and all current SDLC capability names', async () => {
  const host = 'gitlab.example.test';
  const opts = options(host);
  const found = await discoverPlugins(opts);
  expect(found.byHost.get(host)?.metadata).toMatchObject({
    name: 'gitlab',
    forge: 'gitlab',
    protocol: 1,
    hosts: [host],
    mutationConditions: { 'pr.merge': ['head'] },
  });
  expect(found.byHost.get(host)?.metadata.capabilities).toEqual(expect.arrayContaining(operations));
  expect(await checkForgeAccess({ host, operations }, opts)).toMatchObject({
    ok: false,
    error: { kind: 'no_credential' },
  });
  expect(
    await checkForgeAccess({ host, operations }, options(host, undefined, 'fake-token')),
  ).toMatchObject({
    ok: true,
    plugin: { name: 'gitlab' },
    credentialSource: 'GITLAB_TOKEN',
  });
  const answer = await dispatchForge(
    {
      op: 'resolve',
      operationId: 'resolve-test',
      remote: 'https://' + host + ':443/group/subgroup/project/-/issues/42',
      web: true,
    },
    opts,
  );
  expect(answer.response).toMatchObject({
    ok: true,
    result: {
      value: {
        repo: { host: host + ':443', path: 'group/subgroup/project', hostClaim: true },
        subject: { kind: 'issue', number: 42 },
      },
    },
  });
});

test('Archon executes the real repo preflight through the compiled plugin against a fake GitLab', async () => {
  const observed = [];
  let denied = false;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      observed.push([request.method, url.pathname, url.searchParams.get('source_branch')]);
      expect(request.headers.get('private-token')).toBe('fake-token');
      if (denied) return Response.json({ message: 'redacted by plugin' }, { status: 403 });
      const path = '/api/v4/projects/group%2Fsubgroup%2Fproject';
      const identity = { id: 7, path_with_namespace: 'group/subgroup/project' };
      if (url.pathname === path || url.pathname === '/api/v4/projects/7')
        return Response.json(identity);
      if (
        url.pathname === path + '/merge_requests' ||
        url.pathname === '/api/v4/projects/7/merge_requests'
      ) {
        return Response.json([]);
      }
      return Response.json({}, { status: 404 });
    },
  });
  try {
    const host = server.url.host;
    const repo = { host, path: 'group/subgroup/project' };
    const opts = options(host, server.url.origin, 'fake-token');
    expect(await checkForgeAccess({ repo, operations }, opts)).toMatchObject({
      ok: true,
      plugin: { name: 'gitlab' },
    });
    expect(
      observed.some(
        ([method, path, branch]) =>
          method === 'GET' && path.endsWith('/merge_requests') && branch === 'archon-forge-check',
      ),
    ).toBe(true);
    denied = true;
    const failed = await dispatchForge(
      {
        op: 'pr.edit-body',
        operationId: 'denied-write',
        ref: { repo, number: 1 },
        body: 'updated body',
      },
      opts,
    );
    expect(failed.response).toMatchObject({
      ok: false,
      error: { kind: 'authorization', status: 403 },
      mutation: { outcome: 'refused' },
    });
    expect(observed.every(([method]) => method === 'GET')).toBe(true);
  } finally {
    await server.stop(true);
  }
});

test('Archon accepts verified mutation results and distinguishes failed read-back', async () => {
  let description = 'before';
  let refuseRead = false;
  const methods = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== '/api/v4/projects/group%2Fproject/merge_requests/1') {
        return Response.json(null, { status: 404 });
      }
      methods.push(request.method);
      if (request.method === 'PUT') {
        const input = await request.json();
        description = input.description;
        refuseRead = description === 'force read-back failure';
      } else if (refuseRead) {
        return Response.json(null, { status: 500 });
      }
      return Response.json({
        iid: 1,
        web_url: url.origin + '/group/project/-/merge_requests/1',
        state: 'opened',
        draft: true,
        source_branch: 'feature',
        target_branch: 'main',
        source_project_id: 3,
        target_project_id: 3,
        sha: 'a'.repeat(40),
        description,
      });
    },
  });
  try {
    const host = server.url.host;
    const ref = { repo: { host, path: 'group/project' }, number: 1 };
    const opts = options(host, server.url.origin, 'fake-token');
    const edit = (body) =>
      dispatchForge(
        {
          op: 'pr.edit-body',
          operationId: crypto.randomUUID(),
          ref,
          body,
        },
        opts,
      );
    expect((await edit('after')).response).toMatchObject({
      ok: true,
      result: { op: 'pr.edit-body', value: { changed: true, outcome: 'applied', target: ref } },
    });
    expect((await edit('after')).response).toMatchObject({
      ok: true,
      result: { op: 'pr.edit-body', value: { changed: false } },
    });
    expect((await edit('force read-back failure')).response).toMatchObject({
      ok: false,
      mutation: {
        outcome: 'verification_failed',
        leaveBehind: 'The merge request description may have changed',
      },
    });
    expect(methods).toEqual(['GET', 'PUT', 'GET', 'GET', 'GET', 'PUT', 'GET']);
  } finally {
    await server.stop(true);
  }
});

test('reads the pinned revision both on stdin and through the installed Archon contract', async () => {
  const pinned = 'b'.repeat(40);
  const head = 'a'.repeat(40);
  const project = '/api/v4/projects/group%2Fproject';
  const mrPath = project + '/merge_requests/1';
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === mrPath) {
        return Response.json({
          iid: 1, sha: head, source_branch: 'feature', source_project_id: 1, target_project_id: 1,
        });
      }
      if (pathname === project + '/repository/commits/' + pinned) {
        return Response.json({ id: pinned });
      }
      if (pathname === project + '/pipelines' && searchParams.get('sha') === pinned) {
        return Response.json([]);
      }
      if (pathname === project + '/repository/commits/' + pinned + '/statuses') {
        return Response.json([{ id: 7, name: 'gate', sha: pinned, ref: 'feature', status: 'failed' }]);
      }
      return Response.json({}, { status: 404 });
    },
  });
  try {
    const host = server.url.host;
    const ref = { repo: { host, path: 'group/project' }, number: 1 };
    const input = { op: 'checks.state', operationId: 'pinned', ref, revision: pinned };
    // Exercise the wire format directly: the baseline host predates this optional field.
    const argv = [executable, '--host', host, '--api-origin', server.url.origin, 'op', input.op];
    const child = Bun.spawn(argv, {
      env: { ARCHON_FORGE_TOKEN: 'fake-token' },
      stdin: new Blob([JSON.stringify(input)]),
      stdout: 'pipe',
    });
    const response = await new Response(child.stdout).json();
    expect(response).toMatchObject({
      ok: true,
      result: { value: { ref, revision: pinned, summary: { state: 'red' } } },
    });
    expect(await child.exited).toBe(0);

    const request = checksRequestSchema.shape.revision
      ? input
      : {
          op: 'checks.commit',
          operationId: 'pinned-commit',
          repo: ref.repo,
          at: { kind: 'revision', revision: pinned },
        };
    const dispatched = await dispatchForge(request, options(host, server.url.origin, 'fake-token'));
    expect(dispatched.response).toMatchObject({
      ok: true,
      result: { op: request.op, value: { revision: pinned, summary: { state: 'red' } } },
    });
  } finally {
    await server.stop(true);
  }
});
