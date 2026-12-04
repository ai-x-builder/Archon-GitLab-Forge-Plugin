import { expect, test } from 'bun:test';
import { ForgeFailure, GitLabClient } from '../src/client.js';
import { parseArguments, resolveGitLabRequest } from '../src/resolve.js';

const host = 'gitlab.example.test';
const identity = { name: 'gitlab', version: '0.1.0' };
const project = { host, path: 'group/subgroup/project' };

test('resolves GitLab Git remotes and qualified issue/MR URLs', () => {
  const answer = (remote) => resolveGitLabRequest({ remote }, host, identity);
  expect(answer('git@' + host + ':group/subgroup/project.git')).toMatchObject({ repo: project });
  expect(answer('ssh://git@' + host + '/group/subgroup/project.git')).toMatchObject({
    repo: project,
  });
  expect(answer('https://' + host + ':443/group/subgroup/project.git')).toMatchObject({
    repo: { ...project, host: host + ':443' },
  });
  expect(
    resolveGitLabRequest(
      {
        web: true,
        remote:
          'https://' + host + '/group/subgroup/project/-/merge_requests/42?tab=notes#note_123',
      },
      host,
      identity,
    ),
  ).toMatchObject({ repo: project, subject: { kind: 'pr', number: 42 } });
  expect(
    resolveGitLabRequest(
      {
        web: true,
        remote: 'https://' + host + '/group/subgroup/project/-/issues/17',
      },
      host,
      identity,
    ),
  ).toMatchObject({ repo: project, subject: { kind: 'issue', number: 17 } });
  for (const remote of [
    'git@other.example.test:group/subgroup/project.git',
    'https://some-user:token@' + host + '/group/subgroup/project.git',
    'https://' + host + '/group/../project.git',
    'https://' + host + '/group%2Fsubgroup/project.git',
  ]) {
    expect(answer(remote)).toEqual({ kind: 'none', forge: 'none' });
  }
});

test('resolves project work items and ignores unrelated routes', () => {
  const resolve = (path) =>
    resolveGitLabRequest({ web: true, remote: 'https://' + host + '/' + path }, host, identity);
  expect(resolve(project.path + '/-/work_items/17?tab=notes#note_1')).toMatchObject({
    repo: project, subject: { kind: 'issue', number: 17 },
  });
  for (const path of [
    'groups/team/-/work_items/17',
    'team/project/-/work_items/0',
    'team/project/-/blob/main/issues/17',
    'team/project/-/blob/main/-/work_items/17',
    'team/project/-/-/work_items/17',
    'api/v4/projects/123/issues/17',
  ]) {
    expect(resolve(path)).toEqual({ kind: 'none', forge: 'none' });
  }
});

test('requires a trusted same-host API origin with TLS outside loopback', () => {
  expect(parseArguments(['--host', host, 'metadata'])).toEqual({
    host,
    origin: 'https://' + host,
    command: ['metadata'],
  });
  expect(() =>
    parseArguments(['--host', host, '--api-origin', 'https://other.example.test', 'metadata']),
  ).toThrow();
  expect(() =>
    parseArguments(['--host', host, '--api-origin', 'http://' + host, 'metadata']),
  ).toThrow();
  expect(() =>
    parseArguments(['--host', host, '--api-origin', 'https://' + host + '/injected', 'metadata']),
  ).toThrow();
});

test('keeps credentials on the configured origin and follows GitLab pagination', async () => {
  const pages = [];
  const client = new GitLabClient({
    host,
    origin: 'https://' + host,
    token: 'fake-token',
    fetchImpl: async (url, options) => {
      expect(url.origin).toBe('https://' + host);
      expect(url.pathname).toBe('/api/v4/projects/group%2Fsubgroup%2Fproject/issues');
      expect(options.headers['PRIVATE-TOKEN']).toBe('fake-token');
      expect(options.redirect).toBe('manual');
      const page = url.searchParams.get('page');
      pages.push(page);
      return Response.json([page], { headers: { 'x-next-page': page === '1' ? '2' : '' } });
    },
  });
  expect(await client.list(client.project(project) + '/issues')).toEqual(['1', '2']);
  expect(pages).toEqual(['1', '2']);
  expect(() => client.project({ ...project, host: 'other.example.test' })).toThrow(ForgeFailure);
  expect(() => client.project({ ...project, path: 'group/../project' })).toThrow(ForgeFailure);
});

test('does not follow credential-bearing redirects and preserves an uncertain write', async () => {
  const client = new GitLabClient({
    host,
    origin: 'https://' + host,
    token: 'fake-token',
    fetchImpl: async (_url, options) => {
      expect(options.redirect).toBe('manual');
      return new Response(null, {
        status: 302,
        headers: { Location: 'https://other.example.test' },
      });
    },
  });
  await expect(client.get('/projects/test')).rejects.toMatchObject({
    kind: 'invalid_response',
    status: 302,
  });
  await expect(client.write('PUT', '/projects/test', {})).rejects.toMatchObject({
    kind: 'invalid_response',
    outcome: 'outcome_unknown',
  });
});
