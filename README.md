# Archon GitLab Forge Plugin

A GitLab REST API v4 adapter for Archon Forge protocol 1. It connects Archon workflows
to GitLab merge requests, issues, repository files, and CI on GitLab.com and on explicitly
configured self-managed instances.

## Install for GitLab.com

Archon can install the macOS binary for Apple Silicon or Intel from the
[v0.1.3 release](https://github.com/ai-x-builder/Archon-GitLab-Forge-Plugin/releases/tag/v0.1.3).

```sh
archon plugin add ai-x-builder/Archon-GitLab-Forge-Plugin@v0.1.3
archon forge metadata --data '{"host":"gitlab.com"}' --json
```

The installed plugin claims `gitlab.com` by default. Set `GITLAB_TOKEN` in Archon's
process environment or user `.env` file (`~/.archon/.env`, or `$ARCHON_HOME/.env`
when set). `metadata` confirms discovery and can run before the token is configured.

## Configure a self-managed GitLab instance

Download the matching executable from the release, verify its SHA-256 against
`checksums.txt`, and make it executable with `chmod +x`. You can also build it from
source. Place the binary outside Archon's plugin discovery directories and `PATH`,
then register it by absolute path in `~/.archon/config.yaml` or `$ARCHON_HOME/config.yaml`.
Use one registration method per Archon home, since a scanned `gitlab` plugin and
an explicitly registered `gitlab` plugin with `--host` cause a duplicate-name error.

```yaml
forge:
  hosts:
    gitlab.example.com:
      plugin: gitlab
      command: /absolute/path/to/archon-forge-gitlab-darwin-arm64
      args: [--host, gitlab.example.com]
      token_env: GITLAB_TOKEN
```

Set the token in the same Archon instance's environment or user `.env` file. Archon
passes it to the plugin as `ARCHON_FORGE_TOKEN`. The host key must match the repository's
host, including its port if supplied. GitLab must serve `/api/v4` at the site root.
`--api-origin` accepts an HTTPS origin on the same hostname and can select a different
port. Plain HTTP is available on loopback for tests. The plugin refuses redirects.

## Verify repository access

On an Archon version that provides `forge check`, replace `gitlab.com` and
`group/project` with the target repository and list the operations your workflow needs.

```sh
archon forge check --json --data '{"repo":{"host":"gitlab.com","path":"group/project"},"operations":["pr.view","pr.merge"]}'
```

The check verifies plugin discovery, advertised capabilities, and the token's ability
to read merge requests. Test write permissions separately against a disposable project.
The `metadata` command works with Archon CLI v0.14.0. The repository check was verified
with the Archon source revision below.

## Build from source

The build and tests were verified with Bun 1.4.5 and Archon revision `f9543df48`.
Keep the two checkouts alongside each other:

```sh
git clone https://github.com/coleam00/Archon.git Archon
git -C Archon checkout f9543df488651ac0beeac1a6122c5ff83c6b47f8
(cd Archon && bun install)
git clone --branch v0.1.3 https://github.com/ai-x-builder/Archon-GitLab-Forge-Plugin.git
cd Archon-GitLab-Forge-Plugin
bun run build
bun run test
```

If the Archon checkout lives elsewhere, set `ARCHON_SOURCE` to its absolute path
for both commands. The build embeds that checkout's Forge protocol schemas and
writes `dist/archon-forge-gitlab` (`.exe` on Windows). The executable runs standalone.
The tests exercise mocked GitLab responses and a loopback HTTP server.

## Platform behavior

GitLab merge requests implement Archon's pull request operations. The plugin enforces
the requested source head SHA via GitLab's merge API. It refuses conditions that need
atomic base or tree checks. Set the requested squash mode on the MR or in the
project's merge policy before calling the plugin. The plugin verifies that the
effective mode matches the request, then submits the SHA guard without modifying
that mode as part of the merge. The legacy squash path is covered by simulated
GitLab 12.10 responses. It requires a same-project MR with a merge-commit policy,
at least two linear source commits, and a source based on the current target tip.
It pins the source SHA, identifies the squash from the landed commit's second parent,
and verifies both commits against the approved source using the root Git tree entries.
A changed target tip or missing evidence fails verification after the merge may
already have landed. Check the MR before retrying.

GitLab's issue close endpoint does not accept a reason. The plugin records that
reason in a verified note tied to the closing actor and timestamp. GitLab can execute
Quick Actions in submitted Markdown. Operations that only accept text reject
such lines before sending the text. Notes that GitLab would normalize are refused
before submission to preserve Archon's exact content verification.

GitLab scoped labels replace any existing label in the same scope. Before adding
a label containing `::`, the plugin reads the target project's scoped-label
setting through `/api/graphql`. It can add that label when the setting is off,
or when instance metadata confirms Community Edition on a server without that
query. With scoped labels enabled, an addition could replace a label another
writer assigned moments earlier, so the plugin refuses the addition before
writing. It also refuses when it cannot determine support. Existing assignments
are idempotent, and removing a label uses GitLab's single-label operation.

Concurrent plugin processes sharing a user home coordinate issue creation,
issue closure, and marked comments through SQLite locks in
`~/.cache/archon-forge-gitlab/marker-locks`. The directory must be writable.
Workers on separate machines or with separate homes
can still race. If verification reports duplicate markers, inspect the matching
issues or notes before retrying.

For CI, GitLab does not report a per-job required-check allowlist. The plugin
reports the GitLab pipeline rollup and job states. A successful merged-results
pipeline on a synthetic commit does not certify the MR's source head.
On hosts that forward the optional `checks.state.revision`, supplying a full SHA
reads CI for that commit. Omitting it selects the current MR head. With the
documented Archon baseline `f9543df48`, use `checks.commit` to read a specific SHA.

When a job with `allow_failure: true` fails or is canceled, the plugin reports
a neutral result with `rerun: null`. For an MR's current head, `checks.state`
offers retries for blocking jobs in the target project that failed or were
canceled and are still unarchived.

## References

- [Archon Forge protocol](https://archon.diy/reference/forge/#executable-protocol)
- [GitLab merge requests API](https://docs.gitlab.com/api/merge_requests/)
- [GitLab issues API](https://docs.gitlab.com/api/issues/)
- [GitLab notes API](https://docs.gitlab.com/api/notes/)
- [GitLab pipelines API](https://docs.gitlab.com/api/pipelines/)
