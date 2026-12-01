# Archon GitLab Forge Plugin

A GitLab REST API v4 implementation of Archon Forge protocol 1. This project keeps
the plugin outside the Archon engine checkout. It supports GitLab.com and an explicitly
configured self-managed GitLab host.

## Build and test

Bun and an Archon source checkout with workspace dependencies installed are required
to build. The build binds the executable to that checkout's Forge protocol schemas.
At runtime the executable does not depend on Bun being installed, the Archon source
checkout, or a node_modules directory.

On this workspace layout:

    bun run build
    bun run test

The build looks for the sibling Archon checkout by default. Set ARCHON_SOURCE if it
lives elsewhere. Run the build after changing the Archon protocol version. The tests
use mock GitLab responses and a loopback server.

## Configure Archon

Point the Archon instance's config.yaml at the built executable using an absolute path.
Configure the approved GitLab API token in that instance's .env or credential environment.

    forge:
      hosts:
        gitlab.example.com:
          plugin: gitlab
          command: /absolute/path/to/archon-forge-gitlab
          args: [--host, gitlab.example.com]
          token_env: GITLAB_TOKEN

The plugin receives the token through Archon's scoped ARCHON_FORGE_TOKEN hand-off.
The optional --api-origin flag can select a different HTTPS port on the same hostname.
Plain HTTP is accepted on loopback for local integration tests. The plugin refuses
HTTP redirects and does not pass credentials to the redirected address.

Use forge metadata --data '{"host":"gitlab.example.com"}' --json to verify plugin
discovery. For a read-only check of repository access, pass a repo with the exact
host and group/project path to forge check, together with the operations your
workflow pack declares.

## Platform behavior

GitLab merge requests implement Archon's pull request operations. The plugin enforces
the requested source head SHA via GitLab's merge API. It refuses conditions that need
atomic base or tree checks. Set the requested squash mode on the MR or in the
project's merge policy before calling the plugin. The plugin verifies that the
effective mode matches the request, then submits the SHA guard without modifying
that mode as part of the merge. GitLab 12.10 reports the effective choice in the
MR's squash flag. For an explicit squash with an older API, the plugin supports a
same-project MR with a merge-commit policy, at least two linear source commits,
and a source based on the current target tip. It pins the source SHA, identifies
the squash from the landed commit's second parent, and verifies both commits
against the approved source using the complete root Git tree entries returned
by GitLab. A changed target tip or missing evidence fails verification. The
SHA in the merge request is the only atomic condition enforced by GitLab.

GitLab's issue close endpoint does not accept a reason. The plugin records that
reason in a verified note tied to the closing actor and timestamp. GitLab can execute
Quick Actions in submitted Markdown. Operations that only accept text reject
such lines before sending the text. Notes that GitLab would normalize are refused
before submission to preserve Archon's exact content verification.

For CI, GitLab does not report a per-job required-check allowlist. The plugin
reports the GitLab pipeline rollup and job states. A successful merged-results
pipeline on a synthetic commit does not certify the MR's source head.

A forge check verifies discovery, advertised capabilities, and credentials. A repository
check additionally reads merge requests. It leaves write permissions and instance-specific
behavior for a separate test against a disposable project.

## References

- [Archon Forge protocol](https://archon.diy/reference/forge/#executable-protocol)
- [GitLab merge requests API](https://docs.gitlab.com/api/merge_requests/)
- [GitLab issues API](https://docs.gitlab.com/api/issues/)
- [GitLab notes API](https://docs.gitlab.com/api/notes/)
- [GitLab pipelines API](https://docs.gitlab.com/api/pipelines/)
