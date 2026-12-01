import { ForgeFailure } from './client.js';

const objectId = /^[a-f0-9]{40}$/i;
const entryTypes = new Map([
  ['040000', 'tree'],
  ['40000', 'tree'],
  ['100644', 'blob'],
  ['100755', 'blob'],
  ['120000', 'blob'],
  ['160000', 'commit'],
]);

function requireEvidence(condition, message, kind = 'invalid_response') {
  if (!condition) throw new ForgeFailure(kind, message);
}

async function rootEntries(client, projectPath, revision) {
  const entries = await client.list(projectPath + '/repository/tree', {
    ref: revision,
    recursive: false,
  });
  const names = new Set();
  const identities = entries.map(({ name, path, id, mode, type }) => {
    requireEvidence(
      typeof name === 'string' &&
        name.length > 0 &&
        !/[/\0\uFFFD]/.test(name) &&
        path === name &&
        !names.has(name) &&
        typeof id === 'string' &&
        objectId.test(id) &&
        entryTypes.has(mode) &&
        entryTypes.get(mode) === type,
      'GitLab did not expose comparable root tree entries',
    );
    names.add(name);
    return JSON.stringify([name, mode.padStart(6, '0'), type, id]);
  });
  return JSON.stringify(identities.sort());
}

function linearSourceCommits(comparison, base, head) {
  requireEvidence(
    comparison?.commit?.id === head &&
      comparison.compare_timeout === false &&
      comparison.compare_same_ref === false &&
      Array.isArray(comparison.commits),
    'GitLab did not return the pinned source commit comparison',
  );

  const parents = new Map();
  for (const commit of comparison.commits) {
    requireEvidence(
      objectId.test(commit.id) &&
        commit.id !== base &&
        !parents.has(commit.id) &&
        Array.isArray(commit.parent_ids) &&
        commit.parent_ids.length === 1 &&
        objectId.test(commit.parent_ids[0]),
      'Legacy squash requires a complete linear source history',
      'unsupported_op',
    );
    parents.set(commit.id, commit.parent_ids[0]);
  }

  const included = new Set();
  let current = head;
  while (current !== base && parents.has(current) && !included.has(current)) {
    included.add(current);
    current = parents.get(current);
  }
  requireEvidence(
    current === base && included.size === parents.size && included.size >= 2,
    'Legacy squash requires at least two linear source commits based on the target tip',
    'unsupported_op',
  );
  return included;
}

export async function prepareLegacySquash(client, projectPath, project, mr, head, base) {
  requireEvidence(
    project.merge_method === 'merge' &&
      mr.source_project_id === project.id &&
      mr.target_project_id === project.id &&
      objectId.test(head) &&
      objectId.test(base),
    'Legacy squash requires a same-project merge that creates a merge commit',
    'unsupported_op',
  );
  const refs = mr.diff_refs;
  requireEvidence(
    refs?.head_sha === head && refs.start_sha === base && refs.base_sha === base,
    'Legacy squash requires the current target tip to match the merge request base',
    'conflict',
  );

  const comparison = await client.get(projectPath + '/repository/compare', {
    from: base,
    to: head,
    straight: true,
  });
  const commits = linearSourceCommits(comparison, base, head);
  return {
    head,
    base,
    commits,
    targetBranch: mr.target_branch,
    projectId: project.id,
    sourceEntries: await rootEntries(client, projectPath, head),
  };
}

export async function verifyLegacySquash(client, projectPath, mr, landed, plan) {
  const [targetParent, squashParent] = landed.parent_ids;
  // GitLab 12 passes the squashed commit to the ordinary two-parent merge.
  // Comparing the target parent here detects a moved base without advertising an atomic base guard.
  requireEvidence(
    mr.squash === true &&
      mr.target_branch === plan.targetBranch &&
      mr.target_project_id === plan.projectId &&
      mr.source_project_id === plan.projectId &&
      landed.parent_ids.length === 2 &&
      targetParent === plan.base &&
      squashParent !== plan.head &&
      squashParent !== plan.base &&
      squashParent !== landed.id &&
      !plan.commits.has(squashParent) &&
      (mr.squash_commit_sha == null || mr.squash_commit_sha === squashParent),
    'GitLab did not land a distinct squash parent on the verified target commit',
  );

  const squashed = await client.get(projectPath + '/repository/commits/' + squashParent);
  requireEvidence(
    squashed?.id === squashParent &&
      Array.isArray(squashed.parent_ids) &&
      squashed.parent_ids.length === 1 &&
      squashed.parent_ids[0] === plan.base,
    'GitLab squash commit does not have the verified target as its sole parent',
  );
  const [squashEntries, landedEntries] = await Promise.all([
    rootEntries(client, projectPath, squashParent),
    rootEntries(client, projectPath, landed.id),
  ]);
  requireEvidence(
    squashEntries === plan.sourceEntries && landedEntries === plan.sourceEntries,
    'GitLab squash and merge trees do not match the approved source tree entries',
  );
}
