// Pure logic: what a repo should contain, and how it differs. No network, no writes.
import { existsSync, readFileSync } from 'node:fs'

const root = new URL('../', import.meta.url)
const read = (path) => readFileSync(new URL(path, root), 'utf8')

export const TYPES = ['node', 'python', 'static']
/** The repos that opt in. The list stays on this computer, because it can name private repos. */
export function loadRepos(file = 'repos.local.json') {
  if (!existsSync(new URL(file, root))) throw new Error(`${file} is missing. Copy repos.example.json and fill it in.`)
  return JSON.parse(read(file))
}
/** This repo. It gets the GitHub settings, but keeps its own files. */
export const SELF = { name: 'standards', type: 'self' }
export const loadSettings = () => JSON.parse(read('settings.json'))

/** The files the standard manages in one repo, as { path: text }. */
export function filesFor({ name, type, versions }) {
  if (type === SELF.type) return {}
  if (!TYPES.includes(type)) throw new Error(`${name}: unknown type "${type}"`)
  if (type !== 'static' && !versions?.length) throw new Error(`${name}: "versions" is missing`)
  const files = {
    '.github/workflows/ci.yml': read(`templates/ci/${type}.yml`)
      .replaceAll('{{versions}}', JSON.stringify(versions ?? [])),
    '.github/workflows/scorecard.yml': read('templates/scorecard.yml'),
    '.github/dependabot.yml': read(`templates/dependabot/${type}.yml`),
    '.claude/rules/standards.md': read('templates/claude/standards.md'),
    '.claude/settings.json': read('templates/claude/settings.json'),
  }
  if (type === 'node') files['.npmrc'] = read('templates/npmrc')
  return files
}

export const sameFile = (actual, wanted) => actual !== null && actual.trimEnd() === wanted.trimEnd()

/** The newest version in the changelog, such as "v1.2.0", or null. */
export const changelogVersion = (text) => text.match(/^## (v\d+\.\d+\.\d+)\s*$/m)?.[1] ?? null

const newer = (a, b) => a.slice(1).localeCompare(b.slice(1), 'en', { numeric: true }) > 0

/**
 * Why a commit can't be released, or null if it can. `taggedAt` is the commit that already has
 * this version, if any: the same commit means going back to it, or finishing an interrupted release.
 */
export function releaseProblem({ onMain, ciPassed, version, tag, target, taggedAt, current }) {
  if (!onMain) return 'That commit is not on main.'
  if (!ciPassed) return 'CI has not passed on that commit.'
  if (!version) return 'CHANGELOG.md has no version heading, such as "## v1.0.1".'
  if (!version.startsWith(`${tag}.`)) return `${version} does not belong to ${tag}.`
  if (taggedAt && taggedAt !== target) return `${version} is already released. Add a new version to CHANGELOG.md.`
  if (!taggedAt && current && !newer(version, current)) return `${version} is not newer than ${current}.`
  return null
}

/** True if `actual` has everything in `wanted`. Extra keys that GitHub adds are ignored. */
export function covers(actual, wanted) {
  if (Array.isArray(wanted)) {
    return Array.isArray(actual) && actual.length === wanted.length &&
      wanted.every((w) => actual.some((a) => covers(a, w)))
  }
  if (wanted && typeof wanted === 'object') {
    return !!actual && typeof actual === 'object' &&
      Object.entries(wanted).every(([k, w]) => covers(actual[k], w))
  }
  return actual === wanted
}
