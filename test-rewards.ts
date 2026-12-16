/* Daily rewards run — run: npx tsx test-rewards.ts
 *
 * The pieces that can be checked without Simu's servers: the INVENTORY LIST / VAULT
 * reader (fixtures in the game's own wire format, fed in awkward chunks), the login
 * reward lines, the store-page extractors, and a whole character login against a fake
 * game server on localhost. */
import { createServer, type AddressInfo, type Socket } from 'net'
import { StreamReader, type StreamEvent } from './src/lib/holdings-capture'
import { loginCharacter, rewardIn } from './src/lib/reward-login'
import { inputValue, textById, textByClass, balanceOf } from './src/lib/store-rewards'
import { isDue, type RewardsConfig, type RunState } from './src/rewards-cron'

let failures = 0
function check(label: string, cond: boolean, detail?: unknown): void {
  console.log(`${cond ? '  ok  ' : ' FAIL '} ${label}${cond || detail === undefined ? '' : ` — got ${JSON.stringify(detail)}`}`)
  if (!cond) failures++
}

// Shaped like real captures (Lich .xml logs): INV LIST under <output class="mono"/>,
// rows as links; VAULT as indented numbered rows after the urchin's sheet.
const INV = [
  `<!-- CLIENT -->inv list<!-- ENDCLIENT -->`,
  `<roundTime value='1783431018'/><output class="mono"/>`,
  `You take a moment and rummage about your person, taking stock of your possessions...`,
  ``, `You have:`, ``, ``,
  `  <d cmd='remove #100'>a rugged brown backpack</d>`,
  `     -<d cmd='get #101 in #100'>a vial of ithor potion</d>`,
  `     -<d cmd='get #102 in #100'>a nondescript jacket</d>`,
  `        -<d cmd='get #103 in #102 in #100'>a dragon-skull mask &amp; horns</d>`,
  `  <d cmd='remove #104'>a vivid eddy of lavender-hued light</d>`,
  `     -<d cmd='get #105 in #104'>a heavy silk duffel bag</d>`,
  `<output class=""/>`,
  ``,
  `[Use <d cmd='inventory help'>INVENTORY HELP</d> for more options.]`,
  `Roundtime: 3 sec.`,
  `<prompt time="1783431015">&gt;</prompt>`,
].join('\n')

const VAULT = [
  `<roundTime value='1783431209'/>You flag down your urchin and send her to the nearest carousel.`,
  ``, `She returns and hands you a sheet of paper with some words on it...`,
  `<output class="mono"/>`,
  ` ~*~  RUNDMOLEN BROS. STORAGE CO.  ~*~`,
  `           Crossing Branch`, ``,
  `Vault Inventory:`, ``,
  `     (1)  a forest-green carryall`,
  `          (2)  some twilight sapphire cabochons`,
  `               (3)  a tiny pouch`,
  `     (4)  a rugged black backpack`,
  `          (10) a light lumium plate mask`,
  ``,
  `The last note indicates that your vault contains 5 items.`,
  `<output class=""/>`,
  `Roundtime: 5 sec.`,
  `<prompt time="1783431204">HR&gt;</prompt>`,
].join('\n')

function feedAll(text: string, size: number): StreamEvent[] {
  const r = new StreamReader()
  const out: StreamEvent[] = []
  for (let i = 0; i < text.length; i += size) out.push(...r.feed(text.slice(i, i + size)))
  return out
}
const reports = (ev: StreamEvent[]) => ev.filter((e): e is Extract<StreamEvent, { type: 'report' }> => e.type === 'report')

// ── reader ──
for (const size of [1, 7, 64, 100_000]) {
  const ev = feedAll(INV + '\n' + VAULT, size)
  const [inv, vault] = reports(ev)
  check(`chunk ${size}: two reports`, reports(ev).length === 2, reports(ev).length)
  check(`chunk ${size}: inventory rows + depths`,
    JSON.stringify(inv?.items.map(i => i.depth)) === '[0,1,1,2,0,1]', inv?.items)
  check(`chunk ${size}: entities decoded`, inv?.items[3]?.name === 'a dragon-skull mask & horns', inv?.items[3])
  check(`chunk ${size}: vault rows + depths (two-digit index keeps its column)`,
    JSON.stringify(vault?.items.map(i => [i.name, i.depth])) ===
    JSON.stringify([['a forest-green carryall', 0], ['some twilight sapphire cabochons', 1], ['a tiny pouch', 2],
      ['a rugged black backpack', 0], ['a light lumium plate mask', 1]]), vault?.items)
  check(`chunk ${size}: roundtimes read`, ev.filter(e => e.type === 'roundtime').length === 2)
}
{
  // The prompt that ends a report has no newline after it; the report must not wait
  // for the next line to arrive.
  const ev = new StreamReader().feed(INV)
  check('report completes on a trailing prompt with no newline', reports(ev).length === 1)
  check('prompt time read', ev.some(e => e.type === 'prompt' && e.time === 1783431015))
}
{
  // Plain INVENTORY (worn items) has rows of the same shape and must not be captured.
  const ev = new StreamReader().feed(`You are wearing:\n  <d cmd='remove #1'>a hat</d>\n<prompt time="1">&gt;</prompt>`)
  check('plain INVENTORY is not a report', reports(ev).length === 0)
}

// ── login reward lines ──
check('reward line', rewardIn('You have earned the following reward: 10 Elanthian Rewards Points!') === '10 Elanthian Rewards Points')
check('streak line', rewardIn('For logging in 5 consecutive days, you have earned a bonus.') === 'a bonus')
check('ordinary line', rewardIn('Obvious paths: north.') === null)

// ── store page ──
{
  const signin = `<form><input type="hidden" value="tok123" name="__RequestVerificationToken"/><input name="UserName"></form>`
  check('csrf token', inputValue(signin, '__RequestVerificationToken') === 'tok123')
  const page = `<div id="login"><a href="#">Hello, <b>MyAccount</b></a></div>
    <div class="col RewardMessage">Next subscription bonus available in 20 hours</div>
    <div class="balance">Balance: <span>1,234</span> <span>x</span></div>`
  check('#login text (nested tags)', textById(page, 'login') === 'Hello, MyAccount', textById(page, 'login'))
  check('.RewardMessage text', textByClass(page, 'RewardMessage').startsWith('Next subscription bonus'))
  check('.balance > span', balanceOf(page) === '1,234', balanceOf(page))
  check('missing element is empty', textById(page, 'nope') === '')
}

// ── when a user's run is due ──
{
  const TZ = 'America/Chicago', SIX = 6 * 3600_000
  const cfg: RewardsConfig = { enabled: true, at: '03:00', game: 'DR', accounts: ['a'], inventory: true, changedAt: 0 }
  const fresh: RunState = { lastRunDay: null, lastStartedAt: null, lastFinishedAt: null, lastResult: null, lastError: null, accounts: [] }
  const at = (iso: string): number => Date.parse(iso)
  // 2026-12-15 is CST (UTC-6): 03:00 local = 09:00Z.
  check('due at the time', isDue(cfg, fresh, at('2026-12-15T09:00:30Z'), TZ, SIX))
  check('not before it', !isDue(cfg, fresh, at('2026-12-15T08:59:00Z'), TZ, SIX))
  check('not twice in a day', !isDue(cfg, { ...fresh, lastRunDay: '2026-12-15' }, at('2026-12-15T09:30:00Z'), TZ, SIX))
  check('catch-up inside the window (restart mid-run)', isDue(cfg, fresh, at('2026-12-15T13:00:00Z'), TZ, SIX))
  check('no catch-up past it', !isDue(cfg, fresh, at('2026-12-15T15:30:00Z'), TZ, SIX))
  check('off means off', !isDue({ ...cfg, enabled: false }, fresh, at('2026-12-15T09:00:30Z'), TZ, SIX))
  check('a time moved behind now waits for tomorrow',
    !isDue({ ...cfg, changedAt: at('2026-12-15T10:00:00Z') }, fresh, at('2026-12-15T10:01:00Z'), TZ, SIX))
  check('…and runs tomorrow', isDue({ ...cfg, changedAt: at('2026-12-15T10:00:00Z') }, { ...fresh, lastRunDay: null }, at('2026-12-16T09:00:30Z'), TZ, SIX))
}

// ── a whole login against a fake game server ──
async function fakeLogin(opts: { reward: boolean; vault: boolean }): Promise<{ seen: string[]; out: Awaited<ReturnType<typeof loginCharacter>> }> {
  const seen: string[] = []
  const server = createServer((s: Socket) => {
    let buf = ''
    let key = false
    s.setEncoding('latin1')
    s.on('data', (c: string) => {
      buf += c
      let nl: number
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1)
        if (!key) {
          key = true
          setTimeout(() => s.write(
            `<settingsInfo client="1.0.1.28"/>\nWelcome to DragonRealms!\n` +
            (opts.reward ? `You have earned the following reward: 5 Elanthian Rewards Points!\n` : '') +
            `<prompt time="1000">&gt;</prompt>`), 20)
          continue
        }
        if (!line || line.startsWith('/FE:') || line === '<c>') continue
        seen.push(line)
        if (line === 'look in my portal') s.write(`I could not find what you were referring to.\n<prompt time="1001">&gt;</prompt>`)
        // Answers in two pieces, with an unrelated prompt in between first: the wait
        // must hold for the report, not the first prompt it sees.
        if (line === 'inventory list') {
          s.write(`<prompt time="1001">&gt;</prompt>`)
          setTimeout(() => s.write(INV.replace(`<roundTime value='1783431018'/>`, `<roundTime value='1001'/>`)
            .replace('1783431015', '1001')), 30)
        }
        if (line === 'vault standard') {
          s.write(opts.vault
            ? VAULT.replace(`<roundTime value='1783431209'/>`, `<roundTime value='1001'/>`).replace('1783431204', '1001')
            : `You don't have any arrangements with an urchin runner.\n<prompt time="1001">&gt;</prompt>`)
        }
        if (line === 'quit') s.end()
      }
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as AddressInfo).port
  try {
    const out = await loginCharacter({ host: '127.0.0.1', port, key: 'KEY' }, { inventory: true })
    return { seen, out }
  } finally {
    server.close()
  }
}

async function main(): Promise<void> {
  {
    const { seen, out } = await fakeLogin({ reward: true, vault: true })
    check('login: commands in order, then quit',
      JSON.stringify(seen) === JSON.stringify(['look in my portal', 'inventory list', 'vault standard', 'quit']), seen)
    check('login: reward read', out.reward === '5 Elanthian Rewards Points', out.reward)
    check('login: inventory captured (eddy contents included)', out.inv?.length === 6, out.inv?.length)
    check('login: vault captured', out.vault?.length === 5, out.vault?.length)
  }
  {
    const t0 = Date.now()
    const { out } = await fakeLogin({ reward: false, vault: false })
    check('no reward line → already claimed', out.reward === 'already claimed', out.reward)
    check('no vault → note, inventory still kept', !out.vault && out.inv?.length === 6 && out.notes.some(n => n.startsWith('vault standard')), out)
    console.log(`        (no-vault login took ${Date.now() - t0}ms — the vault wait times out by design)`)
  }
  console.log(failures ? `\n${failures} FAILED` : '\nall passed')
  process.exit(failures ? 1 : 0)
}
void main()
