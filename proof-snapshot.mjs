#!/usr/bin/env node
/**
 * Counts the War Room repository and publishes the result to growthpigs/war-room-proof,
 * which rodericandrews.com/proof reads. This file is copied there with every count, so
 * keep it free of anything private.
 *
 *   node proof-snapshot.mjs            count, then publish
 *   node proof-snapshot.mjs --no-push  count, and write public/proof/data.json only
 *
 * Every search ships beside its answer in the JSON. The merged counts end at the moment of the
 * count, so they can be run again later for the same number; issue counts are as of that moment,
 * because an issue can be reopened. A query that fails leaves null, which the page shows as
 * "unavailable". Merged pull requests never
 * fall, so if the total fails, or is lower than the last published one, nothing is written.
 */
import { execFileSync } from 'node:child_process'
import { writeFileSync, mkdirSync, mkdtempSync, existsSync, readFileSync, copyFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const REPO = 'growthpigs/alpha-war-room'
const PROOF_REPO = 'growthpigs/war-room-proof'
const OUT = join(ROOT, 'public/proof/data.json')
const noPush = process.argv.includes('--no-push')

const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', ...opts }).trim()
const gh = (args) => sh('gh', args)
const whole = (text) => { if (!/^\d+$/.test(text)) throw new Error(`not a count: "${text}"`); return Number(text) }
// GitHub flags a search it cut short; that total is too low, so it counts as a failure.
const q = (query) => whole(gh(['api', `search/issues?q=${encodeURIComponent(query)}`, '--jq', 'if .incomplete_results then "incomplete" else .total_count end']))

const today = new Date()
const iso = (d) => d.toISOString().slice(0, 10)
const stamp = (d) => d.toISOString().slice(0, 19) + 'Z'
const now = stamp(today)
const daysAgo = (n) => stamp(new Date(today - n * 864e5))

const queries = {
  merged_prs_total: `repo:${REPO} is:pr is:merged merged:<=${now}`,
  merged_prs_30d: `repo:${REPO} is:pr is:merged merged:${daysAgo(30)}..${now}`,
  merged_prs_7d: `repo:${REPO} is:pr is:merged merged:${daysAgo(7)}..${now}`,
  issues_closed_total: `repo:${REPO} is:issue is:closed closed:<=${now}`,
  issues_open: `repo:${REPO} is:issue is:open`,
}

const safe = (fn) => { try { return fn() } catch (e) { console.error('query failed:', e.message.split('\n')[0]); return null } }

const data = {
  generated_at: today.toISOString(),
  repo: REPO,
  repo_private: true,
  method: 'gh api search/issues (authenticated); tree counts from git ls-tree on origin/main',
  first_merged_pr: safe(() => gh(['pr', 'list', '-R', REPO, '--state', 'merged', '--limit', '100', '--json', 'mergedAt', '--search', 'sort:created-asc', '--jq', 'map(.mergedAt) | min'])),
  counts: Object.fromEntries(Object.entries(queries).map(([k, query]) => [k, { value: safe(() => q(query)), query }])),
  tree: null,
  contributors: safe(() => JSON.parse(gh(['api', `repos/${REPO}/contributors?per_page=5`])).map((c) => ({ login: c.login, contributions: c.contributions }))),
  workflows: safe(() => whole(gh(['api', `repos/${REPO}/actions/workflows`, '--jq', '.total_count']))),
  languages: safe(() => JSON.parse(gh(['api', `repos/${REPO}/languages`]))),
}

// File counts need a checkout of the repository; WAR_ROOM_DIR says where it is.
const WR = process.env.WAR_ROOM_DIR
if (WR && existsSync(join(WR, '.git'))) {
  data.tree = safe(() => {
    sh('git', ['fetch', '-q', 'origin', 'main'], { cwd: WR })
    const head = sh('git', ['rev-parse', '--short', 'origin/main'], { cwd: WR })
    const files = sh('git', ['ls-tree', '-r', '--name-only', head], { cwd: WR, maxBuffer: 64 * 1024 * 1024 }).split('\n')
    const n = (re) => files.filter((f) => re.test(f)).length
    return {
      commits_main: Number(sh('git', ['rev-list', '--count', head], { cwd: WR })),
      commits_30d: Number(sh('git', ['rev-list', '--count', `--since=${daysAgo(30)}`, head], { cwd: WR })),
      test_files: n(/\.(test|spec)\.(ts|tsx|js|py)$/),
      source_files_ts: n(/\.(ts|tsx)$/),
      migrations: n(/migrations?\//i),
      workflow_files: n(/^\.github\/workflows\//),
      head,
    }
  })
}

const total = data.counts.merged_prs_total.value
const refuse = (why) => { console.error(`proof-snapshot: ${why} Nothing written.`); process.exitCode = 1 }
const totalIn = (file) => {
  const n = JSON.parse(readFileSync(file, 'utf8')).counts?.merged_prs_total?.value
  if (!Number.isSafeInteger(n)) throw new Error('no total')
  return n
}
const json = JSON.stringify(data, null, 2) + '\n'

/** Compare with the published count itself, in a fresh clone, so an old local copy cannot hide a drop. */
function publish (stage) {
  sh('gh', ['repo', 'clone', PROOF_REPO, stage, '--', '-q', '--depth', '1', '--branch', 'main'])
  let last
  try { last = totalIn(join(stage, 'proof.json')) } catch { return refuse('the last published count cannot be read.') }
  if (total < last) return refuse(`merged PRs came back as ${total}, below the published ${last}.`)
  const day = `history/${iso(today)}.json`
  mkdirSync(join(stage, 'history'), { recursive: true })
  writeFileSync(join(stage, 'proof.json'), json)
  writeFileSync(join(stage, day), json)
  writeFileSync(join(stage, 'README.md'), readFileSync(join(ROOT, 'scripts/proof-readme.md'), 'utf8')
    .replace('{{DATE}}', iso(today))
    .replace('{{PRS}}', String(total))
    .replace('{{PRS30}}', String(data.counts.merged_prs_30d.value ?? 'n/a'))
    .replace('{{TESTS}}', String(data.tree?.test_files ?? 'n/a'))
    .replace('{{MIGRATIONS}}', String(data.tree?.migrations ?? 'n/a'))
    .replace('{{FIRST}}', String(data.first_merged_pr ?? '').slice(0, 10)))
  copyFileSync(fileURLToPath(import.meta.url), join(stage, 'proof-snapshot.mjs'))
  sh('git', ['add', 'proof.json', day, 'README.md', 'proof-snapshot.mjs'], { cwd: stage })
  sh('git', ['commit', '-q', '-m', `proof: ${iso(today)} · ${total} merged PRs`], { cwd: stage })
  sh('git', ['push', '-q', 'origin', 'main'], { cwd: stage })
  console.log(`published ${total} merged PRs to ${PROOF_REPO}`)
}

if (total == null) refuse('merged PRs could not be counted.')
else if (noPush) {
  const last = existsSync(OUT) ? totalIn(OUT) : 0
  if (total < last) refuse(`merged PRs came back as ${total}, below the saved ${last}.`)
  else { writeFileSync(OUT, json); console.log(`wrote ${total} merged PRs to ${OUT}`) }
} else {
  const dir = mkdtempSync(join(tmpdir(), 'war-room-proof-'))
  try { publish(join(dir, 'repo')) } finally { rmSync(dir, { recursive: true, force: true }) }
}
