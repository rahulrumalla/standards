#!/usr/bin/env node
// Checks repos against the standard and brings them in line. Uses the GitHub CLI's sign-in.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SELF, TYPES, changelogVersion, covers, filesFor, loadRepos, loadSettings, releaseProblem, sameFile } from './lib.mjs'

const OWNER = 'rahulrumalla'
const BRANCH = 'standards/update'
const TAG = 'v1'
const ROOT = fileURLToPath(new URL('../', import.meta.url))
const settings = loadSettings()

const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...opts })

/** Calls the GitHub API. Returns null for 404; every other failure throws. */
function api(path, { method = 'GET', body, raw } = {}) {
  const args = ['api', path, '-X', method]
  if (raw) args.push('-H', 'Accept: application/vnd.github.raw')
  if (body) args.push('--input', '-')
  try {
    const out = run('gh', args, body ? { input: JSON.stringify(body) } : {})
    return raw ? out : out.trim() ? JSON.parse(out) : {}
  } catch (e) {
    const text = String(e.stderr ?? e.message)
    if (text.includes('HTTP 404')) return null
    throw new Error(`${method} ${path}: ${text.trim()}`)
  }
}

function fileDrift(repo) {
  const wanted = filesFor(repo)
  return Object.keys(wanted).filter((path) =>
    !sameFile(api(`repos/${OWNER}/${repo.name}/contents/${path}`, { raw: true }), wanted[path]))
}

/** Settings that differ. Each has a label and, unless something blocks it, a fix. */
function settingDrift(repo, filesOk) {
  const base = `repos/${OWNER}/${repo.name}`
  const info = api(base)
  if (!info) throw new Error(`${base} was not found`)
  const isPublic = info.visibility === 'public'
  const drift = []
  const add = (label, fix, blocked) => drift.push({ label, fix, blocked })

  if (!covers(info, settings.repo)) {
    add('merge options', () => api(base, { method: 'PATCH', body: settings.repo }))
  }
  // GitHub answers 404 here when alerts are off.
  if (!api(`${base}/vulnerability-alerts`)) {
    add('Dependabot alerts', () => api(`${base}/vulnerability-alerts`, { method: 'PUT' }))
  }
  if (!api(`${base}/automated-security-fixes`)?.enabled) {
    add('Dependabot security updates', () => api(`${base}/automated-security-fixes`, { method: 'PUT' }))
  }
  const actions = api(`${base}/actions/permissions`)
  if (!actions.sha_pinning_required) {
    add('actions must be pinned', () => api(`${base}/actions/permissions`, {
      method: 'PUT',
      body: { enabled: true, allowed_actions: actions.allowed_actions ?? 'all', sha_pinning_required: true },
    }))
  }
  if (!covers(api(`${base}/actions/permissions/workflow`), settings.workflow)) {
    add('read-only workflow token', () => api(`${base}/actions/permissions/workflow`, { method: 'PUT', body: settings.workflow }))
  }

  const needsPublic = isPublic ? undefined : 'needs a public repo on the free plan'
  const off = settings.security.filter((s) => info.security_and_analysis?.[s]?.status !== 'enabled')
  if (off.length) {
    add('secret scanning', () => api(base, {
      method: 'PATCH',
      body: { security_and_analysis: Object.fromEntries(off.map((s) => [s, { status: 'enabled' }])) },
    }), needsPublic)
  }

  const existing = isPublic ? api(`${base}/rulesets`) : []
  const ruleset = (label, want, blocked) => {
    const found = existing.find((r) => r.name === want.name)
    const current = found && api(`${base}/rulesets/${found.id}`)
    if (current && covers(current, want)) return
    add(label, () => api(`${base}/rulesets${current ? `/${current.id}` : ''}`, {
      method: current ? 'PUT' : 'POST', body: want,
    }), blocked)
  }
  // Requiring a check that main doesn't have yet would block every merge.
  ruleset('protected main', settings.ruleset, needsPublic ?? (filesOk ? undefined : 'merge the files first'))
  if (repo.type === SELF.type) {
    ruleset('protected release tags', settings.tagRuleset, needsPublic)
    ruleset('permanent version tags', settings.versionRuleset, needsPublic)
  }
  return drift
}

function check(repos) {
  let differs = false
  for (const repo of repos) {
    if (!api(`repos/${OWNER}/${repo.name}`)) {
      console.log(`\n${repo.name}\n  not on GitHub`)
      differs = true
      continue
    }
    const files = fileDrift(repo)
    const drift = settingDrift(repo, !files.length)
    console.log(`\n${repo.name} (${repo.type})`)
    if (!files.length && !drift.length) console.log('  ok')
    for (const f of files) console.log(`  file     ${f}`)
    for (const d of drift) console.log(`  setting  ${d.label}${d.blocked ? ` (${d.blocked})` : ''}`)
    if (files.length || drift.length) differs = true
  }
  if (differs) process.exitCode = 1
}

function applySettings(repo, yes) {
  for (const d of settingDrift(repo, !fileDrift(repo).length)) {
    if (d.blocked) console.log(`skipped    ${d.label}: ${d.blocked}`)
    else if (!yes) console.log(`would set  ${d.label}`)
    else { d.fix(); console.log(`set        ${d.label}`) }
  }
  if (!yes) console.log('Nothing was changed. Add --yes to apply.')
}

function write(dir, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
}

function applyFiles(repo, yes) {
  const changed = fileDrift(repo)
  if (!changed.length) return console.log('Files already match.')
  for (const f of changed) console.log(`${yes ? 'changing' : 'would change'}  ${f}`)
  if (!yes) return console.log('Nothing was changed. Add --yes to open a pull request.')

  if (!api(`repos/${OWNER}/${SELF.name}/git/ref/tags/${TAG}`)) {
    throw new Error(`${OWNER}/${SELF.name} has no ${TAG} tag on GitHub yet, so the shared workflows can't be called.`)
  }
  const all = filesFor(repo)
  // A fresh clone, so work in progress in your own checkout is never touched.
  const dir = join(mkdtempSync(join(tmpdir(), 'standards-')), repo.name)
  const git = (...args) => run('git', ['-C', dir, ...args])
  run('gh', ['repo', 'clone', `${OWNER}/${repo.name}`, dir, '--', '--depth', '1'])
  git('switch', '-c', BRANCH)
  write(dir, Object.fromEntries(changed.map((f) => [f, all[f]])))
  // -f because some repos ignore .claude/. Only the files named here are added.
  git('add', '-f', '--', ...changed)
  git('commit', '-m', 'Apply shared development standards')
  // No force: this stops if an earlier update is still open.
  git('push', '-u', 'origin', BRANCH)
  console.log(run('gh', ['pr', 'create', '-R', `${OWNER}/${repo.name}`, '--head', BRANCH,
    '--title', 'Apply shared development standards',
    '--body', `Brings these files in line with ${OWNER}/standards:\n\n${changed.map((f) => `- \`${f}\``).join('\n')}`]).trim())
}

function init(dir, type, versions) {
  if (!dir || !TYPES.includes(type)) throw new Error(`Usage: init <folder> <${TYPES.join('|')}> [version ...]`)
  const files = filesFor({ name: dir, type, versions })
  const clash = Object.keys(files).filter((f) => existsSync(join(dir, f)))
  if (clash.length) throw new Error(`Already there, so nothing was written: ${clash.join(', ')}`)
  write(dir, files)
  console.log(`Wrote ${Object.keys(files).join(', ')}. Add the repo to repos.local.json once it is on GitHub.`)
}

function hooks(dir) {
  if (!dir || !existsSync(join(dir, '.git'))) throw new Error('Usage: hooks <folder of a local repo>')
  const old = readdirSync(join(dir, '.git', 'hooks')).filter((f) => !f.endsWith('.sample'))
  if (old.length) throw new Error(`${dir} has its own hooks (${old.join(', ')}), which would stop running. Nothing was changed.`)
  run('git', ['-C', dir, 'config', 'core.hooksPath', join(ROOT, 'hooks')])
  console.log(`${dir} now runs the hooks in ${join(ROOT, 'hooks')}`)
}

/** Gives a commit its permanent version tag and points v1 at it, which changes every repo that follows v1. */
function release(commit, yes) {
  const git = (...args) => run('git', ['-C', ROOT, ...args]).trim()
  const ok = (...args) => { try { git(...args); return true } catch { return false } }
  const at = (ref) => (ok('rev-parse', '--verify', `${ref}^{commit}`) ? git('rev-parse', `${ref}^{commit}`) : null)
  const versionAt = (ref) => changelogVersion(git('show', `${ref}:CHANGELOG.md`))

  // Tags here become an exact copy of GitHub's, so an unpushed one can't mislead the checks.
  git('fetch', '--prune', 'origin', '+refs/heads/main:refs/remotes/origin/main', '+refs/tags/*:refs/tags/*')
  const target = at(commit ?? 'origin/main')
  if (!target) throw new Error(`There is no commit or version "${commit}".`)
  const old = at(`refs/tags/${TAG}`)
  if (old === target) return console.log(`${TAG} is already there.`)

  const version = versionAt(target)
  const taggedAt = version && at(`refs/tags/${version}`)
  const problem = releaseProblem({
    onMain: ok('merge-base', '--is-ancestor', target, 'origin/main'),
    ciPassed: !!api(`repos/${OWNER}/${SELF.name}/commits/${target}/check-runs?check_name=CI%20passed`)?.check_runs
      .some((c) => c.conclusion === 'success'),
    version, tag: TAG, target, taggedAt,
    current: old && versionAt(old),
  })
  if (problem) throw new Error(problem)

  console.log(`${TAG}: ${old ? versionAt(old) : 'new'} -> ${version} (${target.slice(0, 7)})`)
  if (old) console.log(git('diff', '--stat', old, target, '--', '.github/workflows'))
  if (!yes) return console.log('Nothing was changed. Add --yes to release.')
  if (!taggedAt) git('tag', '-s', version, '-m', version, target)
  git('tag', '-s', '-f', TAG, '-m', `${TAG} at ${version}`, target)
  // Both tags or neither.
  git('push', '--atomic', 'origin', `refs/tags/${version}`, `+refs/tags/${TAG}`)
  console.log(`Released. Every repo uses it from its next CI run.${old ? ` To undo: release ${versionAt(old)} --yes` : ''}`)
}

const USAGE = `Usage:
  standards.mjs check [repo ...]            show what differs; changes nothing
  standards.mjs files <repo> [--yes]        open a pull request with the shared files
  standards.mjs settings <repo> [--yes]     change the GitHub settings
  standards.mjs init <folder> <type> [version ...]   start a new repo
  standards.mjs hooks <folder>              scan commits and block pushes to main, on this computer
  standards.mjs release [version] [--yes]   release main, or go back to a version, for every repo at once`

const argv = process.argv.slice(2)
const yes = argv.includes('--yes')
const [command, ...args] = argv.filter((a) => a !== '--yes')
const pick = (name) => {
  if (name === SELF.name) return SELF
  const repo = loadRepos().find((r) => r.name === name)
  if (!repo) throw new Error(`"${name ?? ''}" is not in repos.local.json`)
  return repo
}

try {
  if (command === 'check') check(args.length ? args.map(pick) : [SELF, ...loadRepos()])
  else if (command === 'files') applyFiles(pick(args[0]), yes)
  else if (command === 'settings') applySettings(pick(args[0]), yes)
  else if (command === 'init') init(args[0], args[1], args.slice(2))
  else if (command === 'hooks') hooks(args[0])
  else if (command === 'release') release(args[0], yes)
  else { console.log(USAGE); process.exitCode = command ? 2 : 0 }
} catch (e) {
  console.error(e.message)
  process.exitCode = 2
}
