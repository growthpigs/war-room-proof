#!/usr/bin/env node
/**
 * Proof snapshot. Governing issue: growthpigs/personal-brand#724.
 *
 *   node scripts/proof-snapshot.mjs            → public/proof/data.json (+ push to growthpigs/war-room-proof)
 *   node scripts/proof-snapshot.mjs --no-push  → local file only
 *
 * WHY THIS EXISTS. The War Room repo is private, so "check my GitHub" proves nothing to a
 * recruiter. This script reads the real numbers through an authenticated `gh` and writes them
 * to two places: the site (rodericandrews.com/proof reads data.json) and a repo whose commits
 * GitHub timestamps. That repo has been private since 24 September 2026 (pai-system#1716), so
 * the page links to it only when it opens for a visitor. Nothing here is typed by hand.
 *
 * It runs daily from launchd, com.pai.proof-snapshot (scripts/proof-daily.sh). It stopped
 * without a word on 18 September 2026 when its hand-made runner folder was lost (#801).
 *
 * HONESTY CONSTRAINT. Every field is the output of a query named in `queries` below, and the
 * query text ships in the JSON so a reader can run it. If a query fails the field is null and
 * the page says "unavailable" rather than showing yesterday's number as today's. If the headline
 * count fails, or is lower than the last one, nothing is written: merged PRs cannot fall.
 */
import { execFileSync } from 'node:child_process'
import { writeFileSync, mkdirSync, existsSync, readFileSync, copyFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir, tmpdir } from 'node:os'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const REPO = 'growthpigs/alpha-war-room'
const PROOF_REPO = 'growthpigs/war-room-proof'
const OUT = join(ROOT, 'public/proof/data.json')
const noPush = process.argv.includes('--no-push')

const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', ...opts }).trim()
const gh = (args) => sh('gh', args)
const q = (query) => Number(gh(['api', `search/issues?q=${encodeURIComponent(query)}`, '--jq', '.total_count']))

const today = new Date()
const iso = (d) => d.toISOString().slice(0, 10)
const daysAgo = (n) => { const d = new Date(today); d.setUTCDate(d.getUTCDate() - n); return iso(d) }

const queries = {
  merged_prs_total: `repo:${REPO} is:pr is:merged`,
  merged_prs_30d: `repo:${REPO} is:pr is:merged merged:>=${daysAgo(30)}`,
  merged_prs_7d: `repo:${REPO} is:pr is:merged merged:>=${daysAgo(7)}`,
  issues_closed_total: `repo:${REPO} is:issue is:closed`,
  issues_open: `repo:${REPO} is:issue is:open`,
}

const safe = (fn) => { try { return fn() } catch (e) { console.error('query failed:', e.message.split('\n')[0]); return null } }

const data = {
  generated_at: today.toISOString(),
  repo: REPO,
  repo_private: true,
  method: 'gh api search/issues (authenticated); tree counts from git ls-tree on origin/main',
  first_merged_pr: safe(() => gh(['pr', 'list', '-R', REPO, '--state', 'merged', '--limit', '1', '--json', 'mergedAt', '--search', 'sort:created-asc', '--jq', '.[0].mergedAt'])),
  counts: Object.fromEntries(Object.entries(queries).map(([k, query]) => [k, { value: safe(() => q(query)), query }])),
  tree: null,
  contributors: safe(() => JSON.parse(gh(['api', `repos/${REPO}/contributors?per_page=5`])).map((c) => ({ login: c.login, contributions: c.contributions }))),
  workflows: safe(() => Number(gh(['api', `repos/${REPO}/actions/workflows`, '--jq', '.total_count']))),
  languages: safe(() => JSON.parse(gh(['api', `repos/${REPO}/languages`]))),
}

// Tree counts need a checkout. Use the primary war-room checkout if present; otherwise skip.
const WR = process.env.WAR_ROOM_DIR || join(homedir(), '_PAI/client-projects/alpha-war-room')
if (existsSync(join(WR, '.git'))) {
  data.tree = safe(() => {
    sh('git', ['fetch', '-q', 'origin', 'main'], { cwd: WR })
    const files = sh('git', ['ls-tree', '-r', '--name-only', 'origin/main'], { cwd: WR }).split('\n')
    const n = (re) => files.filter((f) => re.test(f)).length
    return {
      commits_main: Number(sh('git', ['rev-list', '--count', 'origin/main'], { cwd: WR })),
      commits_30d: Number(sh('git', ['rev-list', '--count', `--since=${daysAgo(30)}`, 'origin/main'], { cwd: WR })),
      test_files: n(/\.(test|spec)\.(ts|tsx|js|py)$/),
      source_files_ts: n(/\.(ts|tsx)$/),
      migrations: n(/migrations?\//i),
      workflow_files: n(/^\.github\/workflows\//),
      head: sh('git', ['rev-parse', '--short', 'origin/main'], { cwd: WR }),
    }
  })
}

const last = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : null
const [total, lastTotal] = [data, last].map((d) => d?.counts?.merged_prs_total?.value ?? null)
if (total == null || (lastTotal != null && total < lastTotal)) {
  console.error(`proof-snapshot: merged PRs came back as ${total}, last count ${lastTotal}. Nothing written.`)
  process.exit(1)
}

mkdirSync(dirname(OUT), { recursive: true })
writeFileSync(OUT, JSON.stringify(data, null, 2) + '\n')
console.log('wrote', OUT)
console.log(JSON.stringify({ prs: data.counts.merged_prs_total.value, prs30: data.counts.merged_prs_30d.value, tests: data.tree?.test_files }, null, 0))

if (!noPush) {
  // Publish to the proof repo: proof.json (latest) + history/YYYY-MM-DD.json, one commit a day.
  const stage = join(tmpdir(), 'war-room-proof')
  if (!existsSync(join(stage, '.git'))) sh('gh', ['repo', 'clone', PROOF_REPO, stage])
  try { sh('git', ['pull', '-q', '--ff-only'], { cwd: stage, stdio: 'pipe' }) } catch { /* fresh repo, no main yet */ }
  try { sh('git', ['checkout', '-q', '-B', 'main'], { cwd: stage, stdio: 'pipe' }) } catch {}
  mkdirSync(join(stage, 'history'), { recursive: true })
  writeFileSync(join(stage, 'proof.json'), JSON.stringify(data, null, 2) + '\n')
  writeFileSync(join(stage, 'history', `${iso(today)}.json`), JSON.stringify(data, null, 2) + '\n')
  const readme = readFileSync(join(ROOT, 'scripts/proof-readme.md'), 'utf8')
    .replace('{{DATE}}', iso(today))
    .replace('{{PRS}}', String(data.counts.merged_prs_total.value))
    .replace('{{PRS30}}', String(data.counts.merged_prs_30d.value))
    .replace('{{TESTS}}', String(data.tree?.test_files ?? 'n/a'))
    .replace('{{MIGRATIONS}}', String(data.tree?.migrations ?? 'n/a'))
    .replace('{{FIRST}}', String(data.first_merged_pr ?? '').slice(0, 10))
  writeFileSync(join(stage, 'README.md'), readme)
  copyFileSync(fileURLToPath(import.meta.url), join(stage, 'proof-snapshot.mjs'))
  sh('git', ['add', '-A'], { cwd: stage })
  const changed = sh('git', ['status', '--porcelain'], { cwd: stage })
  if (changed) {
    sh('git', ['commit', '-q', '-m', `proof: ${iso(today)} · ${data.counts.merged_prs_total.value} merged PRs`], { cwd: stage })
    sh('git', ['push', '-q', '-u', 'origin', 'main'], { cwd: stage })
    console.log('pushed to', PROOF_REPO)
  } else console.log('proof repo unchanged')
}
