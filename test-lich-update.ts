/* Scheduling rules behind the Lich-update restart banner — run: npx tsx test-lich-update.ts
 *
 * The banner makes one promise: the server restarts at the time it shows, never
 * earlier and never unannounced. Every rule that moves that time lives in
 * reconcile(), so this walks it through each case. */
import { slotFor, parseBumpTitle, reconcile, reconcileAll, parsePairs, groups, blockingChecks, parseAliases, canonicalRepo } from './src/lich-update-cron'
import { dayKey } from './src/lib/zoned-clock'

const TZ = 'America/Chicago'
const AT = { hh: 3, mm: 0 }
const SIX_H = 6 * 3600_000
let failures = 0
function check(label: string, cond: boolean): void {
  console.log(`${cond ? '  ok  ' : ' FAIL '} ${label}`)
  if (!cond) failures++
}
const local = (t: number): string => `${dayKey(t, TZ)} ${new Intl.DateTimeFormat('en-US', {
  timeZone: TZ, hour12: false, hour: '2-digit', minute: '2-digit',
}).format(t)}`
const slot = (from: number): number => slotFor(from, TZ, AT, SIX_H)
const soonest = (from: number): number => slotFor(from, TZ, AT, 0)

// ── slot math ──
{
  // A 10:00 check (16:00 UTC in CST) → the following night's 03:00.
  const opened = Date.parse('2026-11-20T16:05:00Z')
  check('10:05 opening merges at 03:00 the next morning', local(slot(opened)) === '2026-11-21 03:00')
  // Opened at 22:00: 03:00 is only 5h away, under the notice → the night after.
  const late = Date.parse('2026-11-21T04:00:00Z')            // 22:00 CST on the 20th
  check('22:00 opening skips to the night after (notice < 6h)', local(slot(late)) === '2026-11-22 03:00')
  // Opened 20:59 → 6h01m to 03:00 → tonight.
  const edge = Date.parse('2026-11-21T02:59:00Z')
  check('20:59 opening still makes tonight (6h01m notice)', local(slot(edge)) === '2026-11-21 03:00')
  // Fall-back night: 03:00 still exists and is still 03:00.
  const fb = Date.parse('2026-10-31T15:00:00Z')              // 10:00 CDT Sat
  check('across fall-back, still 03:00 local', local(slot(fb)) === '2026-11-01 03:00')
}

// ── title parsing ──
{
  const t = parseBumpTitle('Bump Lich v5.24.2 → v5.25.0')
  check('parses from/to tags', t.from === 'v5.24.2' && t.to === 'v5.25.0')
  check('unparseable title → nulls', parseBumpTitle('Something else').to === null)
}

// ── reconcile ──
type Pr = Parameters<typeof reconcile>[1]
const pr = (o: Partial<NonNullable<Pr>> = {}): NonNullable<Pr> => ({
  number: 30, title: 'Bump Lich v5.25.0 → v5.26.0', html_url: 'https://x/30',
  head: { sha: 'aaa' }, labels: [{ name: 'lich-update' }], ...o,
})
const t0 = Date.parse('2026-11-20T16:05:00Z')
{
  const a = reconcile(null, pr(), t0, slot)!
  check('first sighting schedules', a.phase === 'scheduled' && local(a.mergeAt) === '2026-11-21 03:00')
  check('carries versions', a.from === 'v5.25.0' && a.to === 'v5.26.0')

  const b = reconcile(a, pr(), t0 + 3600_000, slot)!
  check('later polls keep the same slot', b.mergeAt === a.mergeAt)

  const c = reconcile(a, pr({ head: { sha: 'bbb' } }), t0 + 12 * 3600_000, slot)!   // 22:05 CST
  check('new head commit reschedules from scratch', c.sha === 'bbb' && local(c.mergeAt) === '2026-11-22 03:00')

  const held = reconcile(a, pr({ labels: [{ name: 'lich-update' }, { name: 'hold' }] }), t0 + 3600_000, slot)!
  check('hold label → held', held.phase === 'held')
  check('draft → held', reconcile(a, pr({ draft: true }), t0, slot)!.phase === 'held')

  const resumed = reconcile(held, pr(), t0 + 12 * 3600_000, slot)!                    // 22:05 CST
  check('releasing a hold re-applies the notice period',
    resumed.phase === 'scheduled' && local(resumed.mergeAt) === '2026-11-22 03:00')

  const missed = reconcile(a, pr(), a.mergeAt + 30 * 60_000, slot)!
  check('missed slot moves a night, never catches up', missed.mergeAt > a.mergeAt + 20 * 3600_000)
  const inGrace = reconcile(a, pr(), a.mergeAt + 5 * 60_000, slot)!
  check('inside the grace window the slot stands', inGrace.mergeAt === a.mergeAt)

  check('closed PR clears the schedule', reconcile(a, null, t0, slot) === null)

  const merging = { ...a, phase: 'merging' as const, mergingSince: a.mergeAt }
  check('merged PR keeps "restarting" until the restart',
    reconcile(merging, null, a.mergeAt + 10 * 60_000, slot)?.phase === 'merging')
  check('…but not forever', reconcile(merging, null, a.mergeAt + 2 * 3600_000, slot) === null)
  const stuck = reconcile(merging, pr(), a.mergeAt + 2 * 3600_000, slot)!
  check('a merge the workflow refused goes back on the schedule',
    stuck.phase === 'scheduled' && stuck.mergeAt > a.mergeAt + 20 * 3600_000)
  // What startLichUpdateCron does on boot after merging (mergingSince: 0).
  check('boot after the merge clears it', reconcile({ ...merging, mergingSince: 0 }, null, a.mergeAt + 600_000, slot) === null)
}

// ── feature sets + pairing ──
{
  check('parses a cross-repo pair', JSON.stringify(parsePairs('Notes\n\nMerges with: jackfperryjr/magiserver#43', 'jackfperryjr/l4nt3rn'))
    === JSON.stringify(['jackfperryjr/magiserver#43']))
  check('bare #N is the same repo; bold label ok', JSON.stringify(parsePairs('**Merges with:** #12, Owner/Other#3', 'a/b'))
    === JSON.stringify(['a/b#12', 'owner/other#3']))
  check('no line, no pairs', parsePairs('Mentions #12 in passing', 'a/b').length === 0)

  // Renamed repos: an old name in a Merges with line is the same PR, not a third member.
  check('old Lantern name resolves to the current one',
    JSON.stringify(parsePairs('Merges with: jackfperryjr/magiloom#306', 'jackfperryjr/magiserver'))
      === JSON.stringify(['jackfperryjr/l4nt3rn#306']))
  check('case folds through the alias', canonicalRepo('JackFPerryJr/Magiloom') === 'jackfperryjr/l4nt3rn')
  check('unaliased repo is untouched', canonicalRepo('Owner/Other') === 'owner/other')
  const chain = parseAliases(' a/old = a/mid , a/mid=a/new, bad, x/y=x/y')
  check('aliases parse, skip junk and self-maps', chain.size === 2)
  check('alias chains resolve', canonicalRepo('a/old', chain) === 'a/new')
  check('alias loop cannot hang', typeof canonicalRepo('l/a', parseAliases('l/a=l/b,l/b=l/a')) === 'string')

  const SERVER = 'jackfperryjr/magiserver', LANTERN = 'jackfperryjr/l4nt3rn'
  const feat = reconcile(null, pr({ number: 50, title: 'Feature set 063.', labels: [{ name: 'scheduled-merge' }] }), t0, slot)!
  check('scheduled-merge PR is a feature, no versions', feat.kind === 'feature' && feat.from === null && feat.repo === SERVER)

  // Server PR seen at 10:05 (slot tomorrow 03:00); Lantern PR seen at 22:05. Lantern
  // restarts nothing, so it needs no notice: the pair keeps tomorrow 03:00.
  const server = { number: 50, title: 'Feature set 063.', html_url: 'u', head: { sha: 's1' },
    labels: [{ name: 'scheduled-merge' }], body: `Merges with: ${LANTERN}#300`, repo: SERVER }
  const lantern = { number: 300, title: 'Feature set 302.', html_url: 'u', head: { sha: 'l1' },
    labels: [{ name: 'scheduled-merge' }], body: `Merges with: ${SERVER}#50`, repo: LANTERN }
  const a1 = reconcileAll([], [server], t0, slot, soonest)
  const a2 = reconcileAll(a1, [server, lantern], t0 + 12 * 3600_000, slot, soonest)
  const s2 = a2.find(p => p.repo === SERVER)!, l2 = a2.find(p => p.repo === LANTERN)!
  check('pair shares one slot', s2.mergeAt === l2.mergeAt && local(s2.mergeAt) === '2026-11-21 03:00')
  // The other way round: Lantern first (no notice), server seen at 22:05 with no
  // deployment to join. The pair takes the server's noticed slot, the later one.
  const b1 = reconcileAll([], [lantern], t0 + 12 * 3600_000, slot, soonest)
  check('a Lantern PR alone takes the next slot, notice or not', local(b1[0]!.mergeAt) === '2026-11-21 03:00')
  const b2 = reconcileAll(b1, [lantern, server], t0 + 12 * 3600_000 + 60_000, slot, soonest)
  check('…but paired with a new server deployment, both take its noticed (later) slot',
    b2.every(p => local(p.mergeAt) === '2026-11-22 03:00'))
  check('pair is one group', groups(a2).length === 1 && groups(a2)[0]!.length === 2)
  // Set 072's miss: the server PR still named Lantern by its old repo name. That must
  // be the same two-member group, with no external third member to block it.
  const oldName = { ...server, body: 'Merges with: jackfperryjr/magiloom#300' }
  const g4 = groups(reconcileAll([], [oldName, lantern], t0, slot, soonest))
  check('old repo name in Merges with still makes one two-member group',
    g4.length === 1 && g4[0]!.length === 2 && g4[0]!.includes(`${LANTERN}#300`))
  // Only the server side names the pair (old name): still one group, so Lantern can't
  // merge alone on a different night.
  const g5 = groups(reconcileAll([], [oldName, { ...lantern, body: '' }], t0, slot, soonest))
  check('one-sided old-name pair still groups both', g5.length === 1 && g5[0]!.length === 2)
  const unrelated = { ...lantern, number: 301, body: '' }
  // The server PR still names #300, which isn't scheduled: that ref stays in its group
  // as an external member (the merge step requires it to be merged or closed).
  const g3 = groups(reconcileAll([], [server, unrelated], t0, slot))
  check('an unpaired PR is its own group', g3.length === 2 && g3.some(g => g.length === 1 && g[0] === `${LANTERN}#301`))
  const held = reconcileAll(a2, [server, { ...lantern, labels: [{ name: 'scheduled-merge' }, { name: 'hold' }] }], t0 + 13 * 3600_000, slot)
  check('holding one member leaves the other scheduled (and the merge step skips the group)',
    held.find(p => p.repo === LANTERN)!.phase === 'held' && held.find(p => p.repo === SERVER)!.phase === 'scheduled')
}

// ── joining a deployment already scheduled ──
{
  const SERVER = 'jackfperryjr/magiserver', LANTERN = 'jackfperryjr/l4nt3rn'
  const sp = (n: number, o: Record<string, unknown> = {}) => ({ number: n, title: `Feature set ${n}.`, html_url: 'u',
    head: { sha: `s${n}` }, labels: [{ name: 'scheduled-merge' }], body: '', repo: SERVER, ...o })
  const late = t0 + 12 * 3600_000                    // 22:05 CST: tonight's 03:00 is under 6h away
  const tonight = reconcileAll([], [sp(60)], t0, slot, soonest)
  check('a deployment seen at 10:05 is tonight', local(tonight[0]!.mergeAt) === '2026-11-21 03:00')

  const joined = reconcileAll(tonight, [sp(60), sp(61)], late, slot, soonest)
  check('a server PR seen at 22:05 rides tonight\'s deployment', joined.every(p => local(p.mergeAt) === '2026-11-21 03:00'))
  const lich = reconcileAll(tonight, [sp(60), pr({ number: 62, repo: SERVER })], late, slot, soonest)
  check('…a Lich bump too', lich.every(p => local(p.mergeAt) === '2026-11-21 03:00'))

  check('with no deployment scheduled, a server PR at 22:05 still needs the notice',
    local(reconcileAll([], [sp(61)], late, slot, soonest)[0]!.mergeAt) === '2026-11-22 03:00')
  const lanternOnly = reconcileAll([], [sp(300, { repo: LANTERN })], t0, slot, soonest)
  check('a Lantern-only slot is no deployment to join',
    local(reconcileAll(lanternOnly, [sp(300, { repo: LANTERN }), sp(61)], late, slot, soonest).find(p => p.pr === 61)!.mergeAt) === '2026-11-22 03:00')
  const held = reconcileAll(tonight, [sp(60, { labels: [{ name: 'scheduled-merge' }, { name: 'hold' }] })], t0 + 3600_000, slot, soonest)
  check('a held deployment is no deployment to join',
    local(reconcileAll(held, [sp(60, { labels: [{ name: 'scheduled-merge' }, { name: 'hold' }] }), sp(61)], late, slot, soonest)
      .find(p => p.pr === 61)!.mergeAt) === '2026-11-22 03:00')
  const recommit = reconcileAll(tonight, [sp(60, { head: { sha: 'new' } })], late, slot, soonest)
  check('a new commit on a deployment PR keeps tonight (the restart is already announced)', local(recommit[0]!.mergeAt) === '2026-11-21 03:00')
  const after = reconcileAll(tonight, [sp(60), sp(61)], tonight[0]!.mergeAt + 30 * 60_000, slot, soonest)
  check('once tonight has passed, nothing joins it', after.find(p => p.pr === 61)!.mergeAt > tonight[0]!.mergeAt + 20 * 3600_000)
}

// ── which checks hold a merge ──
{
  const mac = 'build (macos-latest, --x64 --arm64, dist-macos, dist/*.dmg, true)'
  check('a cancelled macOS packaging leg does not hold the merge',
    blockingChecks([{ name: 'checks', conclusion: 'success' }, { name: mac, conclusion: 'cancelled' }]).length === 0)
  check('a failed macOS packaging leg does not hold it either',
    blockingChecks([{ name: mac, conclusion: 'failure' }]).length === 0)
  check('a cancelled Windows leg still holds it',
    blockingChecks([{ name: 'build (windows-latest, dist-windows, dist/*.exe)', conclusion: 'cancelled' }]).length === 1)
  check('a red required check still holds it',
    blockingChecks([{ name: 'checks', conclusion: 'failure' }, { name: 'queue', conclusion: 'skipped' }]).join() === 'checks')
}

if (failures) { console.log(`\n${failures} FAILED`); process.exit(1) }
console.log('\nALL PASSED')
