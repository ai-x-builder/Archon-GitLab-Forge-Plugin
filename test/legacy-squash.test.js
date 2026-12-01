import { expect, test } from 'bun:test';
import { mergeRequestHandlers } from '../src/merge-requests.js';

const ref = { repo: { host: 'legacy.example.test', path: 'team/repo' }, number: 7 };
const projectPath = '/projects/team%2Frepo';
const mrPath = projectPath + '/merge_requests/7';
const base = 'a'.repeat(40);
const intermediate = 'b'.repeat(40);
const head = 'c'.repeat(40);
const squash = 'd'.repeat(40);
const merge = 'e'.repeat(40);

const openMr = {
  iid: ref.number,
  state: 'opened',
  work_in_progress: false,
  squash: true,
  sha: head,
  source_branch: 'change',
  target_branch: 'target',
  source_project_id: 5,
  target_project_id: 5,
  diff_refs: { head_sha: head, start_sha: base, base_sha: base },
  web_url: 'https://legacy.example.test/team/repo/-/merge_requests/7',
};

const sourceEntries = [
  { name: 'lib', path: 'lib', mode: '040000', type: 'tree', id: '1'.repeat(40) },
  { name: 'readme', path: 'readme', mode: '100644', type: 'blob', id: '2'.repeat(40) },
];

function fixture({
  sourceMr = openMr,
  targetTip = base,
  commits = [
    { id: head, parent_ids: [intermediate] },
    { id: intermediate, parent_ids: [base] },
  ],
  landedParents = [base, squash],
  squashParents = [base],
  squashEntries = sourceEntries,
  mergeEntries = [...sourceEntries].reverse(),
  observedSquash = true,
} = {}) {
  const writes = [];
  const treeReads = [];
  const client = {
    writes,
    treeReads,
    project: () => projectPath,
    async get(path, query) {
      switch (path) {
        case mrPath:
          return writes.length
            ? {
                ...sourceMr,
                state: 'merged',
                squash: observedSquash,
                merge_commit_sha: merge,
                squash_commit_sha: null,
              }
            : sourceMr;
        case projectPath:
          return { id: 5, path_with_namespace: ref.repo.path, merge_method: 'merge' };
        case projectPath + '/repository/branches/target':
          return { name: 'target', commit: { id: targetTip } };
        case projectPath + '/repository/compare':
          expect(query).toEqual({ from: base, to: head, straight: true });
          return { commit: { id: head }, compare_timeout: false, compare_same_ref: false, commits };
        case projectPath + '/repository/commits/' + merge:
          return { id: merge, parent_ids: landedParents };
        case projectPath + '/repository/commits/' + squash:
          return { id: squash, parent_ids: squashParents };
        default:
          throw new Error('Unexpected GitLab test route');
      }
    },
    async list(path, query) {
      expect(path).toBe(projectPath + '/repository/tree');
      expect(query.recursive).toBe(false);
      treeReads.push(query.ref);
      if (query.ref === head) return sourceEntries;
      if (query.ref === squash) return squashEntries;
      if (query.ref === merge) return mergeEntries;
      throw new Error('Unexpected pinned tree');
    },
    async write(method, path, body) {
      writes.push({ method, path, body });
    },
  };
  return client;
}

function submit(client) {
  return mergeRequestHandlers['pr.merge'](client, { ref, method: 'squash', conditions: { head } });
}

test('proves a legacy squash via the pinned history, second parent and root entries', async () => {
  const client = fixture();
  const result = await submit(client);
  expect(client.writes).toEqual([{ method: 'PUT', path: mrPath + '/merge', body: { sha: head } }]);
  expect(client.treeReads).toEqual([head, squash, merge]);
  expect(result).toMatchObject({
    method: 'squash',
    conditions: { head },
    enforcedConditions: ['head'],
    landed: { commit: merge, tree: null, parents: [base, squash] },
  });
});

for (const [label, fixtureOptions] of [
  ['only one commit', { commits: [{ id: head, parent_ids: [base] }] }],
  ['an incomplete comparison', { commits: [{ id: head, parent_ids: [intermediate] }] }],
  ['a non-linear source', { commits: [{ id: head, parent_ids: [intermediate, base] }] }],
]) {
  test('does not submit a legacy squash with ' + label, async () => {
    const client = fixture(fixtureOptions);
    await expect(submit(client)).rejects.toMatchObject({
      kind: 'unsupported_op',
      outcome: 'refused',
    });
    expect(client.writes).toEqual([]);
  });
}

test('refuses before writing when the current target no longer matches the diff base', async () => {
  const client = fixture({ targetTip: intermediate });
  await expect(submit(client)).rejects.toMatchObject({ kind: 'conflict', outcome: 'refused' });
  expect(client.writes).toEqual([]);
});

for (const [label, fixtureOptions] of [
  ['a changed target parent', { landedParents: [intermediate, squash] }],
  ['the head reused as a parent', { landedParents: [base, head] }],
  ['a source ancestor reused as a parent', { landedParents: [base, intermediate] }],
  ['a wrong squash parent', { squashParents: [intermediate] }],
  [
    'a squash tree with different content',
    { squashEntries: [{ ...sourceEntries[0], id: '3'.repeat(40) }] },
  ],
  [
    'a landed tree with different permissions',
    { mergeEntries: [sourceEntries[0], { ...sourceEntries[1], mode: '100755' }] },
  ],
  ['a changed squash setting', { observedSquash: false }],
]) {
  test('reports verification failure after a legacy squash with ' + label, async () => {
    const client = fixture(fixtureOptions);
    await expect(submit(client)).rejects.toMatchObject({
      kind: 'invalid_response',
      outcome: 'verification_failed',
    });
    expect(client.writes).toHaveLength(1);
  });
}
