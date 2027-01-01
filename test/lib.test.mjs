import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { test } from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SELF, changelogVersion, covers, filesFor, loadRepos, loadSettings, releaseProblem, sameFile } from '../bin/lib.mjs'

const root = new URL('../', import.meta.url)
const text = (path) => readFileSync(new URL(path, root), 'utf8')
const CI = '.github/workflows/ci.yml'
const node = { name: 'x', type: 'node', versions: ['22', '26'] }

test('every listed repo renders with no placeholder left', () => {
  for (const repo of loadRepos('repos.example.json')) {
    for (const file of Object.values(filesFor(repo))) assert.doesNotMatch(file, /\{\{versions\}\}/)
  }
})

test('only node repos get an .npmrc', () => {
  assert.ok(filesFor(node)['.npmrc'])
  assert.equal(filesFor({ name: 'x', type: 'static' })['.npmrc'], undefined)
})

test('bad entries are refused', () => {
  assert.throws(() => filesFor({ name: 'x', type: 'ruby' }), /unknown type/)
  assert.throws(() => filesFor({ name: 'x', type: 'node' }), /versions/)
})

test('an edit, another ref or a missing file is drift', () => {
  const want = filesFor(node)[CI]
  assert.ok(sameFile(`${want}\n`, want))
  assert.ok(!sameFile(want.replace('CI passed', 'Other'), want))
  assert.ok(!sameFile(want.replaceAll('@v1', '@main'), want))
  assert.ok(!sameFile(null, want))
})

test('covers ignores extra keys and order, not missing or extra rules', () => {
  const { ruleset } = loadSettings()
  const live = structuredClone(ruleset)
  live.id = 1
  live.rules.reverse()
  assert.ok(covers(live, ruleset))
  live.rules.pop()
  assert.ok(!covers(live, ruleset))
  assert.ok(!covers({ bypass_actors: [{ actor_id: 1 }] }, { bypass_actors: [] }))
})

test('branch rules require the check that every ci.yml reports', () => {
  const rule = loadSettings().ruleset.rules.find((r) => r.type === 'required_status_checks')
  const name = rule.parameters.required_status_checks[0].context
  const files = readdirSync(new URL('templates/ci/', root)).map((f) => `templates/ci/${f}`)
  for (const f of [...files, CI]) assert.ok(text(f).includes(`name: ${name}\n`), f)
})

test('every outside action is pinned to a commit', () => {
  const dir = new URL('../.github/workflows/', import.meta.url)
  for (const f of readdirSync(dir)) {
    for (const [, use] of readFileSync(new URL(f, dir), 'utf8').matchAll(/uses: (\S+)/g)) {
      assert.match(use, /^\.\/|@[0-9a-f]{40}$/, `${f}: ${use}`)
    }
  }
})

test('callers use v1 and pin everything else', () => {
  for (const f of ['templates/scorecard.yml', ...readdirSync(new URL('templates/ci/', root)).map((f) => `templates/ci/${f}`)]) {
    for (const [, use] of text(f).matchAll(/uses: (\S+)/g)) assert.match(use, /^rahulrumalla\/standards\/\S+@v1$|@[0-9a-f]{40}$/, f)
  }
})

test('a release needs main, passing CI and a new version', () => {
  const good = { onMain: true, ciPassed: true, version: 'v1.10.0', tag: 'v1', target: 'b', taggedAt: null, current: 'v1.9.0' }
  const problem = (change) => releaseProblem({ ...good, ...change })
  assert.equal(problem({}), null)
  assert.equal(problem({ current: null }), null)
  assert.match(problem({ onMain: false }), /not on main/)
  assert.match(problem({ ciPassed: false }), /CI/)
  assert.match(problem({ version: null }), /no version heading/)
  assert.match(problem({ version: 'v2.0.0' }), /does not belong/)
  assert.match(problem({ taggedAt: 'a' }), /already released/)
  assert.match(problem({ version: 'v1.8.0' }), /not newer/)
  assert.equal(problem({ version: 'v1.8.0', taggedAt: 'b' }), null, 'going back')
  assert.equal(changelogVersion('# Log\n\n## Unreleased\n\n## v1.2.3\n\n## v1.2.2\n'), 'v1.2.3')
  assert.equal(changelogVersion('# Log\n'), null)
})

test('releasing, updating and going back, against a throwaway remote', () => {
  const dir = mkdtempSync(join(tmpdir(), 'release-'))
  const repo = join(dir, 'repo')
  const key = join(dir, 'key')
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key])
  writeFileSync(join(dir, 'gitconfig'),
    `[user]\nname = T\nemail = t@example.com\nsigningkey = ${key}.pub\n[gpg]\nformat = ssh\n[init]\ndefaultBranch = main\n`)
  // Stands in for the GitHub CLI: CI has passed on every commit.
  writeFileSync(join(dir, 'gh'), '#!/bin/sh\necho \'{"check_runs":[{"conclusion":"success"}]}\'\n', { mode: 0o755 })
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), GIT_CONFIG_SYSTEM: '/dev/null' }
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: 'pipe' }).trim()
  const release = (...args) => spawnSync(process.execPath, ['bin/standards.mjs', 'release', ...args], { cwd: repo, env, encoding: 'utf8' })
  const remote = (tag) => git('ls-remote', 'origin', `refs/tags/${tag}^{}`).split('\t')[0]
  const commit = (version) => {
    writeFileSync(join(repo, 'CHANGELOG.md'), `# Changelog\n\n## ${version}\n`)
    git('add', '.')
    git('commit', '-q', '-m', version)
    git('push', '-q', 'origin', 'main')
    return git('rev-parse', 'HEAD')
  }
  execFileSync('git', ['init', '-q', '--bare', join(dir, 'remote')], { env })
  execFileSync('git', ['init', '-q', repo], { env })
  git('remote', 'add', 'origin', join(dir, 'remote'))
  cpSync(new URL('bin', root), join(repo, 'bin'), { recursive: true })
  cpSync(new URL('settings.json', root), join(repo, 'settings.json'))

  const first = commit('v1.0.0')
  assert.match(release().stdout, /Nothing was changed/)
  assert.equal(remote('v1'), '')
  assert.equal(release('--yes').status, 0)
  assert.deepEqual([remote('v1'), remote('v1.0.0')], [first, first])

  const second = commit('v1.0.1')
  assert.equal(release('--yes').status, 0)
  assert.deepEqual([remote('v1'), remote('v1.0.1'), remote('v1.0.0')], [second, second, first])

  assert.equal(release('v1.0.0', '--yes').status, 0)
  assert.deepEqual([remote('v1'), remote('v1.0.1')], [first, second])

  git('commit', '-q', '--allow-empty', '-m', 'no new version')
  git('push', '-q', 'origin', 'main')
  const refused = release('--yes')
  assert.equal(refused.status, 2)
  assert.match(refused.stderr, /already released/)
  assert.equal(remote('v1'), first)
})

test('this repo follows its own Claude rules', () => {
  assert.deepEqual(filesFor(SELF), {})
  assert.equal(text('.claude/rules/standards.md'), text('templates/claude/standards.md'))
  const shared = JSON.parse(text('templates/claude/settings.json')).permissions
  const own = JSON.parse(text('.claude/settings.json')).permissions
  for (const list of ['deny', 'ask']) for (const rule of shared[list]) assert.ok(own[list].includes(rule), rule)
})

test('the push hook stops main, but not branches, tags or the first push', () => {
  const sha = 'a'.repeat(40)
  const none = '0'.repeat(40)
  const push = (ref, old) => spawnSync(fileURLToPath(new URL('hooks/pre-push', root)),
    { input: `refs/heads/x ${sha} ${ref} ${old}\n` }).status
  assert.equal(push('refs/heads/main', sha), 1)
  assert.equal(push('refs/heads/master', sha), 1)
  assert.equal(push('refs/heads/main', none), 0)
  assert.equal(push('refs/heads/feature', sha), 0)
  assert.equal(push('refs/tags/v1', sha), 0)
})

test('the commit hook refuses to run without gitleaks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hook-'))
  execFileSync('git', ['init', '-q', dir])
  const r = spawnSync('/bin/sh', [fileURLToPath(new URL('hooks/pre-commit', root))],
    { cwd: dir, env: { PATH: '/nonexistent' }, encoding: 'utf8' })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /not installed/)
})
