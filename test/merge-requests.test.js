import { describe, expect, test } from 'bun:test';
import { ForgeFailure } from '../src/client.js';
import { mergeRequestHandlers as handlers } from '../src/merge-requests.js';

const repo = { host: 'gitlab.example.com', path: 'group/sub/project' };
const ref = { repo, number: 7 };
const projectPath = '/projects/group%2Fsub%2Fproject';
const mrPath = projectPath + '/merge_requests/7';
const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const mergeSha = 'c'.repeat(40);
const defaults = {
  iid: 7,
  title: 'Use the new implementation',
  description: 'Changes the implementation',
  source_branch: 'feature/test',
  target_branch: 'dev',
  source_project_id: 120,
  target_project_id: 120,
  state: 'opened',
  draft: false,
  squash: false,
  squash_on_merge: false,
  sha: head,
  diff_refs: { head_sha: head, start_sha: base, base_sha: base },
  created_at: '2026-11-25T12:00:00Z',
  web_url: 'https://gitlab.example.com/group/sub/project/-/merge_requests/7',
};

function fakeClient(get, list, mutate) {
  const writes = [];
  return {
    writes,
    project: (repo) => '/projects/' + encodeURIComponent(repo.path),
    get: async (path, query) => get(path, query),
    list: async (path, query) => list(path, query),
    write: async (method, path, body) => {
      writes.push({ method, path, body });
      return mutate(method, path, body);
    },
  };
}

function missingDiffsRoute() {
  throw new ForgeFailure('not_found', 'Missing diffs route', 'refused', { status: 404 });
}

describe('GitLab merge requests', () => {
  test('a qualified any-state lookup reads the newest match and excludes fork heads', async () => {
    const older = {
      ...defaults,
      iid: 6,
      created_at: '2026-11-21T12:00:00Z',
    };
    const newer = {
      ...defaults,
      state: 'merged',
      merged_at: '2026-11-25T12:10:00Z',
    };
    const client = fakeClient(
      (path) => {
        if (path === projectPath) return { id: 120, path_with_namespace: repo.path };
        expect(path).toBe(mrPath);
        return newer;
      },
      (path, query) => {
        expect(path).toBe(projectPath + '/merge_requests');
        expect(query).toMatchObject({ source_branch: 'feature/test', scope: 'all' });
        expect(query.state).toBeUndefined();
        return [{ ...defaults, iid: 8, source_project_id: 121 }, older, newer];
      },
    );

    const result = await handlers['pr.view'](client, {
      selector: { kind: 'head', repo, headRepo: repo, head: 'feature/test', state: 'any' },
    });

    expect(result.pr).toMatchObject({ number: 7, state: 'merged', head_repo: repo });
    expect(result.timestamps).toMatchObject({
      merged_at: '2026-11-25T12:10:00.000Z',
      closed_at: null,
    });
  });

  test('draft creation sends the GitLab title prefix and verifies independent read-back', async () => {
    const client = fakeClient(
      (path) => {
        if (path === '/version') return { version: '17.9.1-ee' };
        if (path === projectPath + '/repository/branches/feature%2Ftest') {
          return { name: 'feature/test', commit: { id: head } };
        }
        expect(path).toBe(mrPath);
        return { ...defaults, draft: true, title: 'Draft: Use the new implementation' };
      },
      undefined,
      () => ({ iid: 7 }),
    );

    const result = await handlers['pr.create'](client, {
      repo,
      headRepo: repo,
      head: 'feature/test',
      headRevision: head,
      base: 'dev',
      title: defaults.title,
      body: defaults.description,
      draft: true,
    });

    expect(client.writes).toEqual([
      {
        method: 'POST',
        path: projectPath + '/merge_requests',
        body: {
          source_branch: 'feature/test',
          target_branch: 'dev',
          title: 'Draft: Use the new implementation',
          description: defaults.description,
        },
      },
    ]);
    expect(result).toMatchObject({
      target: repo,
      outcome: 'applied',
      changed: true,
      pr: { number: 7, is_draft: true },
    });
  });

  for (const [version, requestedTitle, draftTitle, readyTitle, markers, legacy] of [
    ['12.10.0', 'Draft: Change', 'WIP: Draft: Change', 'Draft: Change', /^(WIP:|WIP\s)/, true],
    ['13.1.1', 'WIP Change', 'WIP Change', 'Change', /^(WIP:|WIP\s)/, true],
    ['13.2.0', 'WIP: Change', 'WIP: Change', 'Change', /^(WIP:|Draft:)/, true],
    ['14.7.9', '[WIP] Change', '[WIP] Change', 'Change', /^(\[WIP\]|WIP:|Draft:)/, false],
    ['14.8.0', 'WIP: Change', 'Draft: WIP: Change', 'WIP: Change', /^Draft:/, false],
    [null, 'WIP migration notes', 'Draft: WIP migration notes', 'WIP migration notes', /^Draft:/, false],
  ]) {
    test(`creates and readies a draft on ${version ?? 'a project with restricted metadata'}`, async () => {
      let title;
      const client = fakeClient(
        (path) => {
          if (path === '/version') {
            if (version) return { version };
            throw new ForgeFailure('authorization', 'No access to metadata', 'refused', {
              status: 403,
            });
          }
          if (path === projectPath) {
            return { id: 120, path_with_namespace: repo.path, squash_option: 'never' };
          }
          if (path.endsWith('/repository/branches/feature%2Ftest')) {
            return { name: defaults.source_branch, commit: { id: head } };
          }
          expect(path).toBe(mrPath);
          const marked = markers.test(title);
          return { ...defaults, title, draft: legacy ? undefined : marked, work_in_progress: marked };
        },
        undefined,
        (_method, _path, body) => {
          title = body.title;
          return { iid: ref.number };
        },
      );
      const result = await handlers['pr.create'](client, {
        repo,
        headRepo: repo,
        head: defaults.source_branch,
        headRevision: head,
        base: 'dev',
        title: requestedTitle,
        body: defaults.description,
        draft: true,
      });
      expect(title).toBe(draftTitle);
      expect(result.pr.is_draft).toBe(true);
      expect((await handlers['pr.ready'](client, { ref })).pr.is_draft).toBe(false);
      expect(title).toBe(readyTitle);
    });
  }

  test('a legacy MR switches to WIP and back without leaving it mergeable on draft', async () => {
    let title = 'Change';
    const client = fakeClient(
      () => ({ ...defaults, title, draft: undefined, work_in_progress: title.startsWith('WIP: ') }),
      undefined,
      (_method, _path, body) => {
        title = body.title;
      },
    );
    expect((await handlers['pr.draft'](client, { ref })).pr.is_draft).toBe(true);
    expect(title).toBe('WIP: Change');
    expect((await handlers['pr.ready'](client, { ref })).pr.is_draft).toBe(false);
    expect(title).toBe('Change');
  });

  test('restoring a modern MR to ready preserves its original WIP title', async () => {
    let title = 'WIP: Migration';
    const client = fakeClient(
      () => ({ ...defaults, title, draft: title.startsWith('Draft: ') }),
      undefined,
      (_method, _path, body) => {
        title = body.title;
      },
    );
    expect((await handlers['pr.draft'](client, { ref })).pr.is_draft).toBe(true);
    expect(title).toBe('Draft: WIP: Migration');
    expect((await handlers['pr.ready'](client, { ref })).pr.is_draft).toBe(false);
    expect(title).toBe('WIP: Migration');
  });

  for (const [version, title, expected] of [
    [null, 'Describe the migration', 'applied'],
    ['14.8.0', 'WIP migration notes', 'applied'],
    ['13.1.0', 'WIP migration notes', 'refused'],
    ['12.10.0', 'Plan WIP migration notes', 'refused'],
    ['12.10.0', 'Plan [WIP] migration', 'refused'],
    ['13.2.0', 'Plan WIP migration notes', 'applied'],
    ['13.2.0', 'Plan Draft: notes', 'refused'],
    ['13.10.0', 'Plan a draft', 'refused'],
    ['13.11.0', 'Plan a draft', 'applied'],
    ['14.3.0', 'Draft - migration', 'refused'],
    ['14.4.0', 'Draft - migration', 'applied'],
    ['14.7.0', 'WIP', 'refused'],
    ['14.7.0', 'Plan WIP: migration', 'refused'],
    ['14.8.0', 'Plan WIP: migration', 'applied'],
    ['hidden', 'Plan WIP: migration', 'unknown'],
  ]) {
    test(`ready MR "${title}" on ${version ?? 'an unknown version'} is ${expected}`, async () => {
      const client = fakeClient(
        (path) => {
          if (path === '/version') {
            expect(version).not.toBeNull();
            if (version === 'hidden') {
              throw new ForgeFailure('authorization', 'No access to metadata', 'refused', {
                status: 403,
              });
            }
            return { version };
          }
          if (path.endsWith('/repository/branches/feature%2Ftest')) {
            return { name: defaults.source_branch, commit: { id: head } };
          }
          expect(path).toBe(mrPath);
          return { ...defaults, title };
        },
        undefined,
        () => ({ iid: ref.number }),
      );
      const result = handlers['pr.create'](client, {
        repo,
        headRepo: repo,
        head: defaults.source_branch,
        headRevision: head,
        base: defaults.target_branch,
        title,
        body: defaults.description,
        draft: false,
      });
      if (expected === 'applied') {
        expect((await result).pr.is_draft).toBe(false);
        expect(client.writes[0].body.title).toBe(title);
      } else {
        await expect(result).rejects.toMatchObject({
          kind: expected === 'unknown' ? 'authorization' : 'invalid_request',
          outcome: 'refused',
        });
        expect(client.writes).toHaveLength(0);
      }
    });
  }

  test('an acknowledged description write is not reported as applied until independently verified', async () => {
    const client = fakeClient(
      () => defaults,
      undefined,
      () => ({ description: 'Candidate' }),
    );

    await expect(
      handlers['pr.edit-body'](client, { ref, body: 'Candidate' }),
    ).rejects.toMatchObject({
      kind: 'invalid_response',
      outcome: 'verification_failed',
      mutation: { leaveBehind: 'The merge request description may have changed' },
    });
    expect(client.writes).toEqual([
      { method: 'PUT', path: mrPath, body: { description: 'Candidate' } },
    ]);
  });

  test('a diff whose listing was capped cannot serve a partial review', async () => {
    const client = fakeClient(
      () => ({ ...defaults, changes_count: '2' }),
      () => [{ old_path: 'existing.js', new_path: 'existing.js', diff: '@@ change' }],
    );

    await expect(handlers['pr.files'](client, { ref })).rejects.toMatchObject({
      kind: 'invalid_response',
      message: 'GitLab returned an incomplete merge request diff',
    });
  });

  test('reads every changed file on GitLab versions without the paginated diffs route', async () => {
    const snapshot = { ...defaults, changes_count: '1' };
    const changes = [{ old_path: 'main.js', new_path: 'main.js', diff: '@@ change' }];
    const client = fakeClient(
      (path) => {
        if (path === mrPath) return snapshot;
        expect(path).toBe(mrPath + '/changes');
        return { ...snapshot, changes };
      },
      missingDiffsRoute,
    );
    expect((await handlers['pr.files'](client, { ref })).files).toEqual([
      { path: 'main.js', previous_path: null, status: 'modified', patch: '@@ change' },
    ]);
  });

  for (const [reason, changed] of [
    ['truncation', { overflow: true }],
    ['an omitted file', { changes: [] }],
    ['a different diff version', { diff_refs: { ...defaults.diff_refs, start_sha: mergeSha } }],
    ['a different MR', { iid: 99 }],
  ]) {
    test(`rejects fallback changes with ${reason}`, async () => {
      const snapshot = { ...defaults, changes_count: '1' };
      const client = fakeClient(
        (path) => path === mrPath
          ? snapshot
          : { ...snapshot, changes: [{ old_path: 'a', new_path: 'a' }], ...changed },
        missingDiffsRoute,
      );
      await expect(handlers['pr.files'](client, { ref })).rejects.toMatchObject({
        kind: 'invalid_response',
      });
    });
  }

  test('compares from the head to the current target-branch SHA', async () => {
    const client = fakeClient((path, query) => {
      if (path === mrPath) return { ...defaults, detailed_merge_status: 'mergeable' };
      if (path === projectPath + '/repository/branches/dev')
        return { name: 'dev', commit: { id: base } };
      expect(path).toBe(projectPath + '/repository/compare');
      expect(query).toEqual({ from: head, to: base, straight: true });
      return { compare_timeout: true, commit: { id: base }, commits: [{ id: base }] };
    });

    await expect(handlers['pr.merge-state'](client, { ref })).resolves.toEqual({
      ref,
      head_revision: head,
      base_branch: 'dev',
      base_revision: base,
      behind: 1,
      mergeable: 'clean',
      merge_commit: null,
    });
  });

  test('reports zero behind for an empty head..base range between distinct SHAs', async () => {
    let comparison = { commits: [], commit: null, compare_same_ref: false };
    const client = fakeClient((path, query) => {
      if (path === mrPath) return { ...defaults, detailed_merge_status: 'mergeable' };
      if (path.endsWith('/branches/dev')) return { name: 'dev', commit: { id: base } };
      expect(path).toBe(projectPath + '/repository/compare');
      expect(query).toEqual({ from: head, to: base, straight: true });
      return comparison;
    });
    const state = () => handlers['pr.merge-state'](client, { ref });
    expect(await state()).toMatchObject({ head_revision: head, base_revision: base, behind: 0 });
    for (const invalid of [
      { commits: [], commit: null, compare_same_ref: true },
      { commits: [], compare_same_ref: false },
      { commits: [], commit: { id: base }, compare_same_ref: false },
      { commits: [{ id: base }], commit: null, compare_same_ref: false },
    ]) {
      comparison = invalid;
      await expect(state()).rejects.toMatchObject({ kind: 'invalid_response' });
    }
  });

  test('rejects an atomic base or tree condition before accessing GitLab', async () => {
    const client = fakeClient(() => {
      throw new Error('Unexpected read');
    });
    await expect(
      handlers['pr.merge'](client, {
        ref,
        method: 'merge',
        conditions: { head, base },
      }),
    ).rejects.toMatchObject({ kind: 'unsupported_op', outcome: 'refused' });
    expect(client.writes).toEqual([]);
  });

  test('refuses a different effective squash mode before submitting a merge', async () => {
    const client = fakeClient((path) => {
      if (path === mrPath) return { ...defaults, squash_on_merge: true };
      return {
        id: 120,
        path_with_namespace: repo.path,
        merge_method: 'merge',
        squash_option: 'default_off',
      };
    });

    await expect(
      handlers['pr.merge'](client, { ref, method: 'merge', conditions: { head } }),
    ).rejects.toMatchObject({ kind: 'conflict', outcome: 'refused' });
    expect(client.writes).toEqual([]);
  });

  test('submits an atomic source-head guard and reports the observed landing commit', async () => {
    let written = false;
    const client = fakeClient(
      (path) => {
        if (path === mrPath) {
          return written
            ? {
                ...defaults,
                state: 'merged',
                merge_commit_sha: mergeSha,
                merged_at: '2026-11-25T12:10:00Z',
              }
            : defaults;
        }
        if (path === projectPath) {
          return {
            id: 120,
            path_with_namespace: repo.path,
            merge_method: 'merge',
            squash_option: 'default_off',
          };
        }
        expect(path).toBe(projectPath + '/repository/commits/' + mergeSha);
        return { id: mergeSha, parent_ids: [base, head] };
      },
      undefined,
      () => {
        written = true;
      },
    );

    const result = await handlers['pr.merge'](client, {
      ref,
      method: 'merge',
      conditions: { head },
    });
    expect(client.writes).toEqual([
      {
        method: 'PUT',
        path: mrPath + '/merge',
        body: { sha: head },
      },
    ]);
    expect(result).toMatchObject({
      target: ref,
      outcome: 'applied',
      changed: true,
      pr: { state: 'merged' },
      method: 'merge',
      conditions: { head },
      enforcedConditions: ['head'],
      landed: { commit: mergeSha, tree: null, parents: [base, head] },
    });
  });

  for (const method of ['merge', 'squash']) {
    test(
      'verifies a ' + (method === 'merge' ? 'legacy merge' : 'modern squash merge'),
      async () => {
        const squash = method === 'squash';
        const squashCommit = 'd'.repeat(40);
        const parents = [base, squash ? squashCommit : head];
        const mergeRequest = {
          ...defaults,
          draft: undefined,
          work_in_progress: false,
          squash,
          squash_on_merge: squash ? true : undefined,
        };
        let written = false;
        const client = fakeClient(
          (path) => {
            if (path === mrPath) {
              return written
                ? {
                    ...mergeRequest,
                    state: 'merged',
                    merge_commit_sha: mergeSha,
                    squash_commit_sha: squash ? squashCommit : null,
                    merged_at: '2026-11-25T12:10:00Z',
                  }
                : mergeRequest;
            }
            if (path === projectPath) {
              return {
                id: 120,
                path_with_namespace: repo.path,
                merge_method: 'merge',
                ...(squash ? { squash_option: 'default_off' } : {}),
              };
            }
            expect(path).toBe(projectPath + '/repository/commits/' + mergeSha);
            return { id: mergeSha, parent_ids: parents };
          },
          undefined,
          () => {
            written = true;
          },
        );

        const result = await handlers['pr.merge'](client, { ref, method, conditions: { head } });
        expect(client.writes).toEqual([
          { method: 'PUT', path: mrPath + '/merge', body: { sha: head } },
        ]);
        expect(result).toMatchObject({
          outcome: 'applied',
          method,
          conditions: { head },
          enforcedConditions: ['head'],
          landed: { commit: mergeSha, parents },
        });
      },
    );
  }

  for (const example of [
    {
      label: 'missing legacy MR squash flag',
      option: undefined,
      squash: undefined,
      effective: undefined,
      kind: 'unsupported_op',
    },
    {
      label: 'legacy squash mismatch',
      option: undefined,
      squash: true,
      effective: undefined,
      kind: 'conflict',
    },
    {
      label: 'a null project squash policy',
      option: null,
      squash: false,
      effective: undefined,
      kind: 'unsupported_op',
    },
    {
      label: 'missing project policy in a modern response',
      option: undefined,
      squash: false,
      effective: false,
      kind: 'unsupported_op',
    },
    {
      label: 'unrecognized project policy',
      option: 'custom',
      squash: false,
      effective: undefined,
      kind: 'unsupported_op',
    },
    {
      label: 'modern project forces squash',
      option: 'always',
      squash: false,
      effective: undefined,
      kind: 'conflict',
    },
  ]) {
    test('refuses ' + example.label + ' before submitting the merge', async () => {
      const client = fakeClient((path) => {
        if (path === mrPath)
          return { ...defaults, squash: example.squash, squash_on_merge: example.effective };
        expect(path).toBe(projectPath);
        return {
          id: 120,
          path_with_namespace: repo.path,
          merge_method: 'merge',
          squash_option: example.option,
        };
      });
      await expect(
        handlers['pr.merge'](client, {
          ref,
          method: example.method ?? 'merge',
          conditions: { head },
        }),
      ).rejects.toMatchObject({ kind: example.kind, outcome: 'refused' });
      expect(client.writes).toEqual([]);
    });
  }

  test('threads verify a reply, then allow idempotent resolution on the same discussion', async () => {
    const thread = '8759de';
    const path = mrPath + '/discussions/' + thread;
    const body = 'This evidence resolves the concern.';
    const openingNote = { id: 12, body: 'Concern', resolvable: true, resolved: false };
    let hasReply = false;
    let solved = false;
    const client = fakeClient(
      (route) => {
        if (route === mrPath) return defaults;
        expect(route).toBe(path);
        return {
          id: thread,
          individual_note: false,
          notes: [
            { ...openingNote, resolved: solved },
            ...(hasReply ? [{ id: 13, body, resolvable: false }] : []),
          ],
        };
      },
      undefined,
      (method, route) => {
        if (method === 'POST') {
          expect(route).toBe(path + '/notes');
          hasReply = true;
          return { id: 13 };
        }
        expect(route).toBe(path);
        solved = true;
        return { id: thread };
      },
    );
    await expect(handlers['pr.thread.reply'](client, { ref, thread, body })).resolves.toMatchObject(
      {
        target: ref,
        changed: true,
        thread,
        comment: { id: '13', url: defaults.web_url + '#note_13' },
      },
    );
    await expect(handlers['pr.thread.resolve'](client, { ref, thread })).resolves.toMatchObject({
      changed: true,
      resolved: true,
    });
    await expect(handlers['pr.thread.resolve'](client, { ref, thread })).resolves.toMatchObject({
      changed: false,
      resolved: true,
    });
    expect(client.writes).toHaveLength(2);
  });
});
