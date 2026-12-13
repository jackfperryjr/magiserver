/* Ad-hoc checks for the operator Discord notifier — run: npx tsx test-notify.ts
 * fetch is stubbed, so nothing is posted. Covers: silence without a webhook,
 * mentions always disabled, length capping, the /admin link, and the disk warning
 * firing once per crossing rather than on every check. */
import { notify, adminLink, checkDisk, _resetDiskWarning, DISK_WARN_PCT, when } from './src/discord-notify'

let failures = 0
function check(label: string, cond: boolean): void {
  console.log(`${cond ? '  ok  ' : ' FAIL '} ${label}`)
  if (!cond) failures++
}

const sent: { url: string; body: { content: string; allowed_mentions: { parse: string[] } } }[] = []
;(globalThis as { fetch: unknown }).fetch = (url: string, init: { body: string }) => {
  sent.push({ url, body: JSON.parse(init.body) })
  return Promise.resolve(new Response('{}'))
}

delete process.env['MAGILOOM_DISCORD_WEBHOOK']; delete process.env['MAGILOOM_INVITE_WEBHOOK']
notify('hello')
check('no webhook → nothing sent', sent.length === 0)
process.env['MAGILOOM_INVITE_WEBHOOK'] = 'https://discord.example/old'
notify('hello')
check('the set-054 variable name still works', sent.length === 1 && sent[0].url === 'https://discord.example/old')
delete process.env['MAGILOOM_INVITE_WEBHOOK']; sent.length = 0

process.env['MAGILOOM_DISCORD_WEBHOOK'] = 'https://discord.example/hook'
notify('@everyone look')
check('sent to the webhook', sent.length === 1 && sent[0].url === 'https://discord.example/hook')
check('mentions are disabled', Array.isArray(sent[0].body.allowed_mentions.parse) && sent[0].body.allowed_mentions.parse.length === 0)
notify('x'.repeat(5000))
check('long messages are capped under Discord\'s 2000', sent[1].body.content.length <= 2000)

delete process.env['MAGILOOM_PUBLIC_URL']; delete process.env['RAILWAY_PUBLIC_DOMAIN']
check('no URL → plain text', adminLink('Open') === 'Open in /admin')
process.env['RAILWAY_PUBLIC_DOMAIN'] = 'srv.example'
check('URL → markdown link', adminLink('Open') === '[Open](https://srv.example/admin)')

// Disk: once per crossing.
sent.length = 0; _resetDiskWarning()
checkDisk(DISK_WARN_PCT - 1)
check('under the line: quiet', sent.length === 0)
checkDisk(DISK_WARN_PCT + 1, 2 * 1073741824)
check('over the line: warns', sent.length === 1 && sent[0].body.content.includes('86% full') && sent[0].body.content.includes('2.0 GB free'))
checkDisk(DISK_WARN_PCT + 3)
check('still over: no repeat', sent.length === 1)
checkDisk(DISK_WARN_PCT - 2)
checkDisk(DISK_WARN_PCT + 1)
check('dipping just under does not re-arm', sent.length === 1)
checkDisk(DISK_WARN_PCT - 10)
checkDisk(DISK_WARN_PCT + 1)
check('after real recovery it warns again', sent.length === 2)
checkDisk(null)
check('unknown usage is ignored', sent.length === 2)

check('times read in Central', /CST|CDT/.test(when(Date.UTC(2026, 11, 13, 9, 0))))

if (failures) { console.error(`\n${failures} check(s) failed`); process.exit(1) }
console.log('\nall notify checks passed')
