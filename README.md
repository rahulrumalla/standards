# Standards

How my repositories are set up: CI, security, dependency updates and branch rules. Change something here and the script brings each listed repo in line.

## The standard

- **CI** runs on every pull request and on `main`. Repos call the shared workflows in `.github/workflows/` at the `v1` tag.
- **Security:** every commit is scanned for secrets. npm packages are checked for known vulnerabilities and valid signatures. Outside actions are pinned to a commit, and each job gets only the permissions it needs. Scorecard rates every public repo weekly.
- **Dependencies:** npm for JavaScript. Dependabot groups updates monthly and waits 7 days; security fixes don't wait.
- **Claude Code** gets the same rules and permissions in every repo.
- **`main`** changes only through a pull request with passing CI and signed commits, squash merged.

On GitHub's free plan, branch rules, secret scanning and Scorecard work only on public repos.

## Use it

You need Node 22 or newer, the GitHub CLI, signed in, and gitleaks (`brew install gitleaks`). Copy `repos.example.json` to `repos.local.json` and list your repos. Git ignores that file, because it can name private repos.

    node bin/standards.mjs check                     # what differs; changes nothing
    node bin/standards.mjs files <repo> --yes        # open a pull request with the shared files
    node bin/standards.mjs settings <repo> --yes     # change the GitHub settings

Without `--yes`, the last two only show what they would do. Merge the files before applying settings, because branch rules need the new CI check to exist.

**Add a repo:** add it to `repos.local.json` with a type (`node`, `python` or `static`), then run the three commands in order. Run `node bin/standards.mjs hooks <folder>` once per local copy, to scan commits for secrets and block pushes to `main`.

**Start a new repo:** `node bin/standards.mjs init <folder> node 26`

**Change a shared workflow:** edit it here, add a version such as `## v1.0.1` to the top of `CHANGELOG.md`, and merge. Nothing reaches the other repos until you release it:

    node bin/standards.mjs release                 # shows what would change
    node bin/standards.mjs release --yes           # every repo uses it from its next CI run
    node bin/standards.mjs release v1.0.0 --yes    # go back to an earlier version

Each version keeps a permanent tag, and `v1` points to the one in use. A commit must be on `main` and have passed CI. For a change that would break repos, start a `v2` tag instead.

Files copied from `templates/` don't follow the tag. Run `files` for each repo to update them.

## Limits

- **The real controls are you and your GitHub account.** `main` needs a pull request but no approval, because you can't approve your own. So read every diff before merging, and protect the account with a passkey or hardware key. Whoever controls it can move `v1`, which runs in every repo.
- Nothing watches or limits what CI connects to. Keep secrets out of CI jobs that install packages.
- Claude's shell commands run in a sandbox in this repo. It can't read the files that permission rules block, or write outside the folder. `gh`, `git commit` and `git push` run outside it, because they need your sign-in or SSH key, and Claude can ask to run others outside it. `standards.mjs` needs your GitHub sign-in, so run it yourself or let Claude run it outside the sandbox.
- Claude's permission rules and the local hooks prevent mistakes, not a determined attacker. An agent that uses your own GitHub sign-in can do what you can. For a firm limit, give it a token without admin rights.

## Where things are

- `repos.local.json`: the repos that opt in, on your computer only
- `settings.json`: GitHub settings and branch rules
- `templates/`: files copied into each repo
- `.github/workflows/`: `node.yml`, `python.yml`, `security.yml` and `scorecard.yml` are shared; the other two check this repo
- `hooks/`: run on your computer before a commit or push
