// The /admin metrics dashboard — a single self-contained HTML page served by the
// server. It's a thin viewer: it asks for the admin key, remembers it in this
// browser (localStorage), then polls /admin/stats?key=… every few seconds and
// renders the live session table. The real gate is server-side (MAGILOOM_ADMIN_TOKEN
// checked on /admin/stats); this page just holds the key and draws the data.
//
// Kept as a string constant (no build step, no external assets) so it ships with the
// server and stays same-origin with the data it fetches. Palette mirrors the
// l4nt3rn.app landing page for a consistent look.

export const ADMIN_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>L4NT3RN · Server Metrics</title>
<link rel="icon" type="image/x-icon" href="/favicon.ico" />
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png" />
<link rel="icon" type="image/png" sizes="16x16" href="/favicon-16x16.png" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
<link href="https://fonts.googleapis.com/css2?family=VT323&family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet" />
<style>
  *,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
  :root{
    --bg:#17133a;--panel:#1e1948;--card:#221c50;--border:#322c60;--border-hi:#544e96;
    --accent:#9a95ff;--accent-dim:#281f5c;--text:#c8c4e8;--bright:#f0eeff;--dim:#645d8e;
    --muted:#8b86cc;--green:#38d838;--red:#dd1818;--amber:#ffab5e;
  }
  body{background:var(--bg);color:var(--text);font-family:'Inter',system-ui,sans-serif;font-size:14px;line-height:1.5;min-height:100vh}
  a{color:var(--accent);text-decoration:none}
  .wrap{max-width:1000px;margin:0 auto;padding:32px 24px}
  h1{font-family:'VT323',monospace;font-size:34px;letter-spacing:.1em;color:var(--accent);text-shadow:0 0 14px rgba(139,134,248,.3)}
  .sub{color:var(--dim);font-size:12px;font-family:'JetBrains Mono',monospace;margin-top:2px}
  .head{display:flex;align-items:flex-end;justify-content:space-between;flex-wrap:wrap;gap:12px;margin-bottom:28px}
  .status{font-size:12px;font-family:'JetBrains Mono',monospace;color:var(--dim)}
  .status b{color:var(--green)}
  .status.err b{color:var(--red)}

  /* login gate */
  .gate{max-width:360px;margin:14vh auto 0;background:var(--card);border:1px solid var(--border);border-radius:12px;padding:28px}
  .gate h1{font-size:28px;margin-bottom:4px}
  .gate p{color:var(--muted);font-size:13px;margin:8px 0 18px}
  .gate input{width:100%;background:var(--panel);border:1px solid var(--border-hi);border-radius:8px;padding:11px 13px;color:var(--bright);font-size:14px;font-family:'JetBrains Mono',monospace;margin-bottom:12px}
  .gate input:focus{outline:none;border-color:var(--accent)}
  .gate button{width:100%;background:#605dd2;border:none;border-radius:8px;padding:11px;color:#fff;font-weight:600;font-size:14px;cursor:pointer;transition:background .15s}
  .gate button:hover{background:#706de0}
  .gate .err{color:var(--red);font-size:12px;min-height:16px;margin-top:8px}
  .gate .hint{color:var(--dim);font-size:11px;margin-top:14px;line-height:1.5}

  /* tiles */
  .tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:14px;margin-bottom:24px}
  .tile{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:18px 20px}
  .tile .k{font-size:11px;text-transform:uppercase;letter-spacing:.09em;color:var(--muted);font-weight:600}
  .tile .v{font-family:'VT323',monospace;font-size:42px;line-height:1;color:var(--bright);margin-top:8px}
  .tile .v.accent{color:var(--accent)}
  .tile .v.green{color:var(--green)}

  /* table */
  .card{background:var(--card);border:1px solid var(--border);border-radius:10px;overflow:hidden}
  .card-h{padding:14px 18px;border-bottom:1px solid var(--border);font-size:12px;text-transform:uppercase;letter-spacing:.09em;color:var(--muted);font-weight:600}
  table{width:100%;border-collapse:collapse;font-size:13px}
  th{text-align:left;padding:10px 18px;font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--dim);font-weight:600;border-bottom:1px solid var(--border)}
  td{padding:11px 18px;border-bottom:1px solid var(--border)}
  tr:last-child td{border-bottom:none}
  .char{font-weight:600;color:var(--bright);font-family:'JetBrains Mono',monospace}
  .char.anon{color:var(--dim);font-style:italic;font-weight:400}
  .dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:7px;vertical-align:middle}
  .dot.on{background:var(--green);box-shadow:0 0 6px var(--green)}
  .dot.off{background:var(--dim)}
  .badge{display:inline-block;padding:2px 8px;border-radius:100px;font-size:11px;font-weight:600}
  .badge.paid{background:rgba(255,171,94,.14);color:var(--amber)}
  .act-btn.on{border-color:var(--green);color:var(--green)}
  .badge.detached{background:var(--accent-dim);color:var(--muted)}
  .empty{padding:34px 18px;text-align:center;color:var(--dim);font-style:italic}

  /* storage gauge */
  .disk{padding:18px}
  .bar{height:10px;background:var(--panel);border:1px solid var(--border-hi);border-radius:100px;overflow:hidden;display:flex}
  .bar span{display:block;height:100%;transition:width .3s}
  .bar .used{background:var(--green)}
  .bar .used.warn{background:var(--amber)}
  .bar .used.crit{background:var(--red)}
  /* Lich logs are drawn as a slice OF the used portion, so it reads as "this much
     of what's gone is logs" rather than as a second, unrelated total. */
  .bar .logs{background:var(--accent);opacity:.85}
  /* The three fixed slices must stay distinguishable from EACH OTHER and from the
     "other used" segment, which cycles green → amber → red with disk pressure. An
     orange/purple pair collapsed to ~11° of hue separation against amber and against
     the periwinkle beside it; magenta + cyan holds ≥33° in every state. */
  .bar .lantern{background:#d96ba8}
  .bar .maps{background:#3fb0c9}
  .disk-legend{display:flex;flex-wrap:wrap;gap:16px;margin-top:12px;font-size:12px;color:var(--muted)}
  .disk-legend i{display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:6px;vertical-align:middle;font-style:normal}
  .disk-legend b{color:var(--bright);font-weight:600;font-family:'JetBrains Mono',monospace}
  .disk-top{margin-top:16px;font-size:12px}
  .disk-top-h{color:var(--dim);text-transform:uppercase;letter-spacing:.06em;font-size:11px;font-weight:600;margin-bottom:7px}
  /* Scoped to the rows container. A bare ".disk-top div" also matched the container
     itself, turning it into a flex row and laying every account out on one line. */
  .disk-rows > div{display:flex;justify-content:space-between;gap:16px;padding:3px 0;font-family:'JetBrains Mono',monospace;color:var(--muted)}
  .disk-rows > div.over b{color:var(--amber)}
  .disk-top b{color:var(--bright);font-weight:600}
  .disk-none{color:var(--dim);font-style:italic}
  /* The pruner also runs at boot and every 6h; this is for when you don't want to
     wait for either. It deletes, so it asks first. */
  .card-h{display:flex;align-items:center;gap:12px}
  .prune-btn,.act-btn{margin-left:auto;background:none;border:1px solid var(--border-hi);border-radius:6px;color:var(--muted);padding:4px 10px;font:inherit;font-size:11px;text-transform:none;letter-spacing:0;cursor:pointer}
  .prune-btn:hover,.act-btn:hover{border-color:var(--accent);color:var(--accent)}
  .inv-add{display:flex;gap:8px;padding:14px 18px;border-bottom:1px solid var(--border)}
  .inv-add input{flex:1;background:var(--panel);border:1px solid var(--border-hi);border-radius:6px;padding:7px 10px;color:var(--bright);font-family:'JetBrains Mono',monospace;font-size:13px}
  .inv-add input:focus{outline:none;border-color:var(--accent)}
  .inv-add .act-btn{margin-left:0}
  .inv-row td:last-child{text-align:right}
  .prune-btn:disabled,.act-btn:disabled{opacity:.5;cursor:default}
  .prune-btn.confirm{border-color:var(--red);color:var(--red)}
  .prune-msg{font-size:11px;color:var(--dim);text-transform:none;letter-spacing:0;font-weight:400}
  /* Daily rewards (and the Lich-update card, which shares these rows). Only the failure
     states are coloured — a green row for "it worked" on a job that works every day is
     noise you stop reading. */
  .loot-rows > div{display:flex;justify-content:space-between;gap:16px;padding:3px 0;font-size:12px;font-family:'JetBrains Mono',monospace;color:var(--muted)}
  .loot-rows b{color:var(--bright);font-weight:600}
  .loot-rows b.bad{color:var(--red)}
  .loot-err{margin-top:10px;font-size:11px;font-family:'JetBrains Mono',monospace;color:var(--red);word-break:break-word}
  .rw-acct{margin-top:14px;font-size:12px;font-family:'JetBrains Mono',monospace}
  .rw-acct-h{display:flex;justify-content:space-between;gap:16px;color:var(--bright);font-weight:600;padding-bottom:4px;border-bottom:1px solid var(--border)}
  .rw-acct-h span:last-child{color:var(--muted);font-weight:400;text-align:right}
  .rw-acct table{width:100%;border-collapse:collapse;margin-top:2px}
  .rw-acct td{padding:3px 8px 3px 0;color:var(--muted);vertical-align:top;font-size:11.5px}
  .rw-acct td.n{color:var(--bright);white-space:nowrap}
  .rw-acct td.c{text-align:right;white-space:nowrap;width:1%}
  .rw-acct .bad{color:var(--red)}
  .rw-acct .dim{color:var(--dim)}
  /* Security card: sandbox state up top, then the newest events. */
  .sec-events{margin-top:10px;font-size:11px;font-family:'JetBrains Mono',monospace;color:var(--muted)}
  .sec-events > div{display:flex;gap:12px;padding:4px 0;border-top:1px solid var(--border)}
  .sec-events .when{color:var(--dim);white-space:nowrap}
  .sec-events .kind{color:var(--bright);min-width:52px}
  .foot{margin-top:20px;font-size:11px;color:var(--dim);font-family:'JetBrains Mono',monospace;display:flex;justify-content:space-between;flex-wrap:wrap;gap:10px}
  .foot a{color:var(--dim)}
  .signout{background:none;border:1px solid var(--border-hi);border-radius:6px;color:var(--muted);padding:4px 10px;font-size:11px;cursor:pointer}
  .signout:hover{border-color:var(--accent);color:var(--accent)}
</style>
</head>
<body>

<div id="gate" class="gate" style="display:none">
  <h1>MAGILOOM</h1>
  <p>Server metrics — sign in with your L4NT3RN admin account.</p>
  <input id="email" type="email" placeholder="Email" autocomplete="username" />
  <input id="pass" type="password" placeholder="Password" autocomplete="current-password" />
  <button id="go">Sign in</button>
  <div id="gateErr" class="err"></div>
  <div class="hint">First time? Signing in with an authorized email creates your admin account (min. 8-character password).</div>
</div>

<div id="dash" class="wrap" style="display:none">
  <div class="head">
    <div>
      <h1>Server Metrics</h1>
      <div class="sub">magiloom · live sessions</div>
    </div>
    <div style="text-align:right">
      <div id="status" class="status">connecting…</div>
      <button id="signout" class="signout" style="margin-top:8px">Sign out</button>
    </div>
  </div>

  <div class="tiles">
    <div class="tile"><div class="k">Playing now</div><div id="t-online" class="v green">–</div></div>
    <div class="tile"><div class="k">Game sessions</div><div id="t-playing" class="v accent">–</div></div>
    <div class="tile"><div class="k">Connections</div><div id="t-conn" class="v">–</div></div>
    <div class="tile"><div class="k">Sessions held</div><div id="t-total" class="v">–</div></div>
    <div class="tile"><div class="k">Lich ports</div><div id="t-lich" class="v">–</div></div>
    <div class="tile"><div class="k">Uptime</div><div id="t-uptime" class="v" style="font-size:28px">–</div></div>
    <div class="tile"><div class="k">Disk used</div><div id="t-disk" class="v">–</div></div>
  </div>

  <div class="card" id="disk-card" style="margin-bottom:24px;display:none">
    <div class="card-h">Storage · /data
      <button id="prune-btn" class="prune-btn">Prune now</button>
      <span id="prune-msg" class="prune-msg"></span>
    </div>
    <div class="disk">
      <div class="bar">
        <span id="bar-lich" class="logs" style="width:0"></span>
        <span id="bar-lantern" class="lantern" style="width:0"></span>
        <span id="bar-maps" class="maps" style="width:0"></span>
        <span id="bar-used" class="used" style="width:0"></span>
      </div>
      <div class="disk-legend">
        <span><i style="background:var(--accent)"></i>Lich logs <b id="d-logs">–</b></span>
        <span><i style="background:#d96ba8"></i>L4NT3RN logs <b id="d-lantern">–</b></span>
        <span><i style="background:#3fb0c9"></i>Lich maps <b id="d-maps">–</b></span>
        <span><i id="d-other-sw" style="background:var(--green)"></i>Other used <b id="d-other">–</b></span>
        <span><i style="background:var(--panel);border:1px solid var(--border-hi)"></i>Free <b id="d-free">–</b></span>
        <span>Total <b id="d-total">–</b></span>
      </div>
      <div class="disk-top">
        <div class="disk-top-h">Largest log holders</div>
        <div id="d-top" class="disk-rows"></div>
      </div>
    </div>
  </div>

  <div class="card" id="loot-card" style="margin-bottom:24px;display:none">
    <div class="card-h">Daily rewards · login + inventory
      <button id="loot-btn" class="act-btn">Run now</button>
      <span id="loot-msg" class="prune-msg"></span>
    </div>
    <div class="disk">
      <div id="loot-rows" class="loot-rows"></div>
      <div id="loot-err" class="loot-err"></div>
      <div id="loot-accts"></div>
    </div>
  </div>

  <div class="card" id="lu-card" style="margin-bottom:24px;display:none">
    <div class="card-h">Scheduled merges · Lich + feature sets
      <button id="lu-btn" class="act-btn">Check Lich now</button>
      <span id="lu-msg" class="prune-msg"></span>
    </div>
    <div class="disk">
      <div id="lu-rows" class="loot-rows"></div>
      <div id="lu-err" class="loot-err"></div>
      <div id="lu-pending" class="rw-acct"></div>
    </div>
  </div>

  <div class="card" id="sec-card" style="margin-bottom:24px;display:none">
    <div class="card-h">Security · Lich sandbox</div>
    <div class="disk">
      <div id="sec-rows" class="loot-rows"></div>
      <div id="sec-events" class="sec-events"></div>
    </div>
  </div>

  <div class="card" id="inv-card" style="margin-bottom:24px">
    <div class="card-h">Signups · <span id="inv-mode">–</span>
      <span id="inv-msg" class="prune-msg" style="margin-left:auto"></span>
    </div>
    <div class="inv-add">
      <input id="inv-email" type="email" placeholder="Invite an email…" autocomplete="off" />
      <button id="inv-btn" class="act-btn">Invite</button>
    </div>
    <table id="req-table" style="display:none">
      <thead><tr><th>Requested</th><th>Note</th><th></th></tr></thead>
      <tbody id="req-rows"></tbody>
    </table>
    <table>
      <thead><tr><th>Invited</th><th>Status</th><th></th></tr></thead>
      <tbody id="inv-rows"></tbody>
    </table>
  </div>

  <div class="card" id="acct-card" style="margin-bottom:24px">
    <div class="card-h">Accounts · keep-alive <span id="acct-count">–</span>
      <span id="acct-msg" class="prune-msg" style="margin-left:auto"></span>
    </div>
    <p style="margin:0 0 10px;color:var(--muted);font-size:12px">Keep-alive holds an account's characters online with no device attached, so scripts keep running after the app closes. Each held character costs server memory. Without it, a session ends a few minutes after the last device leaves.</p>
    <table>
      <thead><tr><th>Account</th><th>Keep-alive</th><th></th></tr></thead>
      <tbody id="acct-rows"></tbody>
    </table>
  </div>

  <div class="card">
    <div class="card-h">Sessions</div>
    <table>
      <thead><tr><th>Character</th><th>Game</th><th>Clients</th><th>Connected for</th><th>Flags</th></tr></thead>
      <tbody id="rows"></tbody>
    </table>
  </div>

  <div class="foot">
    <span id="foot-push">push: –</span>
    <a href="/health" target="_blank">/health</a>
  </div>
</div>

<script>
(function(){
  var TOKEN_LS = 'magiloom-admin-token';
  var gate = document.getElementById('gate'), dash = document.getElementById('dash');
  var emailInput = document.getElementById('email'), passInput = document.getElementById('pass');
  var gateErr = document.getElementById('gateErr');
  var timer = null;

  function showGate(msg){
    if(timer){clearInterval(timer);timer=null;}
    gate.style.display='block'; dash.style.display='none';
    gateErr.textContent = msg || '';
    emailInput.focus();
  }
  function showDash(){ gate.style.display='none'; dash.style.display='block'; }

  function fmtDur(ms){
    if(ms<0)ms=0; var s=Math.floor(ms/1000);
    var d=Math.floor(s/86400); s-=d*86400;
    var h=Math.floor(s/3600); s-=h*3600;
    var m=Math.floor(s/60); s-=m*60;
    if(d)return d+'d '+h+'h';
    if(h)return h+'h '+m+'m';
    if(m)return m+'m '+s+'s';
    return s+'s';
  }
  function esc(t){var d=document.createElement('div');d.textContent=t;return d.innerHTML;}

  function fmtBytes(n){
    if(n==null) return '–';
    if(n < 1024) return n+' B';
    var u=['KB','MB','GB','TB'], i=-1;
    do { n/=1024; i++; } while(n>=1024 && i<u.length-1);
    return (n<10 ? n.toFixed(1) : Math.round(n)) + ' ' + u[i];
  }

  // Volume headroom, with Lich logs called out as a slice of what's used — they're
  // the only thing on /data that grows without a natural bound, so when the bar
  // fills they're the first place to look.
  function renderDisk(disk){
    var card = document.getElementById('disk-card');
    if(!disk || !disk.volume){
      // statfs unavailable — hide the card rather than show empty tiles.
      card.style.display='none';
      document.getElementById('t-disk').textContent='–';
      return;
    }
    card.style.display='block';
    var v = disk.volume;
    var b = (disk.lichLogs && disk.lichLogs.breakdown) || {};
    var lich = b.lichLogs || 0, lantern = b.magiloomLogs || 0, maps = b.lichMaps || 0;
    // The tracked slices can't exceed what's used; scale them down together if a
    // stale cached walk would otherwise overflow the bar.
    var tracked = lich + lantern + maps;
    if(tracked > v.used && tracked > 0){
      var k = v.used / tracked;
      lich *= k; lantern *= k; maps *= k; tracked = v.used;
    }

    var tile = document.getElementById('t-disk');
    tile.textContent = v.pct + '%';
    tile.className = 'v' + (v.pct >= 85 ? '' : v.pct >= 70 ? ' accent' : ' green');
    if(v.pct >= 85) tile.style.color = 'var(--red)'; else tile.style.color = '';

    var pct = function(n){ return ((n / v.total) * 100).toFixed(2) + '%'; };
    document.getElementById('bar-lich').style.width    = pct(lich);
    document.getElementById('bar-lantern').style.width = pct(lantern);
    document.getElementById('bar-maps').style.width    = pct(maps);
    var used = document.getElementById('bar-used');
    used.style.width = pct(v.used - tracked);
    used.className = 'used' + (v.pct >= 85 ? ' crit' : v.pct >= 70 ? ' warn' : '');
    // Keep the legend swatch on the same colour as the segment it labels — it shifts
    // green → amber → red with the bar, and a fixed green would contradict it.
    document.getElementById('d-other-sw').style.background =
      v.pct >= 85 ? 'var(--red)' : v.pct >= 70 ? 'var(--amber)' : 'var(--green)';

    document.getElementById('d-logs').textContent    = fmtBytes(lich);
    document.getElementById('d-lantern').textContent = fmtBytes(lantern);
    document.getElementById('d-maps').textContent    = fmtBytes(maps);
    document.getElementById('d-other').textContent   = fmtBytes(v.used - tracked);
    document.getElementById('d-free').textContent    = fmtBytes(v.free);
    document.getElementById('d-total').textContent   = fmtBytes(v.total);

    var top = (disk.lichLogs && disk.lichLogs.top) || [];
    var el = document.getElementById('d-top');
    if(!top.length){ el.innerHTML = '<span class="disk-none">No Lich logs on disk.</span>'; return; }
    el.innerHTML = top.map(function(u){
      return '<div class="' + (u.overCeiling ? 'over' : '') + '"><span>' + esc(u.userId) +
        (u.overCeiling ? ' (over ceiling)' : '') + '</span><b>' + fmtBytes(u.bytes) + '</b></div>';
    }).join('');
  }

  // One block per user who has daily rewards on (each sets it up in Lantern →
  // Settings → Daily rewards): their schedule, and their last run per character.
  function renderRewards(r){
    var card = document.getElementById('loot-card');
    if(!r || !r.enabled){ card.style.display='none'; return; }
    card.style.display='block';
    var now = Date.now(), rows = [];
    rows.push(['Users with it on', String((r.users || []).length) + ' · times in ' + r.tz, !r.armed]);
    if(r.running) rows.push(['Running', r.running, false]);
    document.getElementById('loot-rows').innerHTML = rows.map(function(x){
      return '<div><span>'+esc(x[0])+'</span><b'+(x[2]?' class="bad"':'')+'>'+esc(x[1])+'</b></div>';
    }).join('');
    document.getElementById('loot-err').textContent = '';
    document.getElementById('loot-accts').innerHTML = (r.users || []).map(function(u){
      var s = u.state || {};
      var head = esc(u.at + ' · ' + u.game + ' · ' + u.accounts + ' account' + (u.accounts === 1 ? '' : 's')
        + (u.inventory ? ' · + inventory' : '') + (u.nextRun ? ' · next ' + new Date(u.nextRun).toLocaleString() : ''));
      var last = s.lastFinishedAt
        ? fmtDur(now - s.lastFinishedAt) + ' ago' + (s.lastRunDay ? ' · for ' + s.lastRunDay : '') + (s.lastResult ? ' · ' + s.lastResult : '')
        : 'never run';
      var bad = s.lastResult === 'error' || s.lastResult === 'partial';
      var accts = (s.accounts || []).map(function(a){
        var store = a.store.ok ? esc(a.store.message) + (a.store.balance ? ' · ' + esc(a.store.balance) : '')
          : '<span class="bad">' + esc(a.store.message || 'store failed') + '</span>';
        var chars = (a.characters || []).map(function(c){
          var what = c.status === 'error' ? '<span class="bad">' + esc(c.error || 'failed') + '</span>'
            : c.status === 'skipped' ? '<span class="dim">' + esc(c.reward || 'skipped') + '</span>'
            : esc(c.reward || '') + (c.notes && c.notes.length ? ' <span class="dim">· ' + esc(c.notes.join(' · ')) + '</span>' : '');
          var counts = c.status === 'ok' && (c.inv != null || c.vault != null)
            ? 'inv ' + (c.inv != null ? c.inv : '–') + ' · vault ' + (c.vault != null ? c.vault : '–') : '';
          return '<tr><td class="n">' + esc(c.name) + '</td><td>' + what + '</td><td class="c">' + counts + '</td></tr>';
        }).join('');
        return '<tr><td class="n dim">' + esc(a.account) + '</td><td colspan="2">' + store + '</td></tr>'
          + (a.error ? '<tr><td></td><td colspan="2" class="bad">' + esc(a.error) + '</td></tr>' : '') + chars;
      }).join('');
      return '<div class="rw-acct"><div class="rw-acct-h"><span>' + esc(u.user) + '</span><span>' + head + '</span></div>'
        + '<div class="' + (bad ? 'loot-err' : 'dim') + '" style="margin:4px 0">Last run: ' + esc(last)
        + (bad && s.lastError ? ' — ' + esc(s.lastError) : '') + '</div>'
        + (accts ? '<table>' + accts + '</table>' : '') + '</div>';
    }).join('');
  }

  // One row per labelled PR. PRs paired with "Merges with:" share a slot and a Hold
  // (holding one holds the group), so the row's button acts on its whole group.
  function renderLichUpdate(u){
    var card = document.getElementById('lu-card');
    if(!u || !u.enabled){ card.style.display='none'; return; }
    card.style.display='block';
    var now = Date.now(), list = u.pending || [], rows = [];
    rows.push(['Schedule', 'Lich check ' + u.checkAt + ' · merges ' + u.mergeAt + ' ' + u.tz, false]);
    rows.push(['Watching', (u.repos || [u.repo]).join(', '), false]);
    rows.push(['Next Lich check', u.armed && u.nextCheck
      ? new Date(u.nextCheck).toLocaleString() + ' (in ' + fmtDur(u.nextCheck - now) + ')' : 'not armed', !u.armed]);
    if(!list.length) rows.push(['Pending', 'none', false]);
    if(u.lastCheck) rows.push(['Last Lich check', fmtDur(now - u.lastCheck.at) + ' ago', !u.lastCheck.ok]);
    if(u.lastMerge) rows.push(['Last merge', (u.lastMerge.prs ? u.lastMerge.prs.join(' + ') : '#' + u.lastMerge.pr)
      + ' · ' + fmtDur(now - u.lastMerge.at) + ' ago', !u.lastMerge.ok]);
    document.getElementById('lu-rows').innerHTML = rows.map(function(r){
      return '<div><span>'+esc(r[0])+'</span><b'+(r[2]?' class="bad"':'')+'>'+esc(r[1])+'</b></div>';
    }).join('');
    var errs = [u.lastPoll, u.lastCheck, u.lastMerge].filter(function(o){ return o && !o.ok && o.error; });
    document.getElementById('lu-err').textContent = errs.length ? errs[0].error : '';
    document.getElementById('lu-pending').innerHTML = list.length ? '<table>' + list.map(function(p){
      var key = p.repo + '#' + p.pr;
      var when = p.phase === 'held' ? '<span class="bad">on hold</span>'
        : p.phase === 'merging' ? 'merged · deploying'
        : esc(new Date(p.mergeAt).toLocaleString() + ' (in ' + fmtDur(p.mergeAt - now) + ')');
      var pairs = p.pairs && p.pairs.length ? ' <span class="dim">· with ' + esc(p.pairs.join(', ')) + '</span>' : '';
      var btn = p.phase === 'merging' ? '' : '<button class="act-btn" data-target="' + esc(key) + '" data-hold="'
        + (p.phase === 'held' ? '0' : '1') + '">' + (p.phase === 'held' ? 'Resume' : 'Hold') + '</button>';
      return '<tr><td class="n"><a href="' + esc(p.url) + '" target="_blank" rel="noopener">' + esc(key) + '</a></td>'
        + '<td>' + esc(p.title) + pairs + '</td><td class="c">' + when + '</td><td class="c">' + btn + '</td></tr>';
    }).join('') + '</table>' : '';
  }

  // Isolation off is the one state worth colouring: everything else here is the
  // record of what the watch has seen, newest first.
  function renderSecurity(s){
    var card = document.getElementById('sec-card');
    if(!s){ card.style.display='none'; return; }
    card.style.display='block';
    var rows = [];
    rows.push(['Isolation', s.isolation ? 'on · ' + s.isolationReason : 'OFF · ' + s.isolationReason, !s.isolation]);
    rows.push(['Accounts with a Lich uid', String(s.sandboxedAccounts || 0), false]);
    rows.push(['Sandboxed Lich running', String(s.sandboxedLich || 0), false]);
    document.getElementById('sec-rows').innerHTML = rows.map(function(r){
      return '<div><span>'+esc(r[0])+'</span><b'+(r[2]?' class="bad"':'')+'>'+esc(r[1])+'</b></div>';
    }).join('');
    var ev = s.events || [];
    document.getElementById('sec-events').innerHTML = ev.length
      ? ev.map(function(e){
          return '<div><span class="when">'+fmtDur(Date.now()-e.at)+' ago</span><span class="kind">'+esc(e.kind)+'</span><span>'+esc(e.message)+'</span></div>';
        }).join('')
      : '<div><span class="when">no events since the last restart</span></div>';
  }

  function renderInvites(v){
    if(!v) return;
    var pending = (v.requests || []).length;
    document.getElementById('inv-mode').textContent =
      (v.inviteOnly ? 'invite-only' : 'open') + ' · ' + v.accounts + ' account' + (v.accounts === 1 ? '' : 's')
      + (pending ? ' · ' + pending + ' request' + (pending === 1 ? '' : 's') : '');
    var reqs = v.requests || [];
    document.getElementById('req-table').style.display = reqs.length ? '' : 'none';
    document.getElementById('req-rows').innerHTML = reqs.map(function(r){
      return '<tr class="inv-row"><td><span class="char">'+esc(r.email)+'</span><br><span style="color:var(--dim);font-size:12px">'+fmtDur(Date.now()-r.at)+' ago</span></td>'
        + '<td>'+(r.note ? esc(r.note) : '<span style="color:var(--dim)">—</span>')+'</td>'
        + '<td><button class="act-btn" data-approve="'+esc(r.email)+'">Approve</button> '
        + '<button class="act-btn" data-decline="'+esc(r.email)+'">Decline</button></td></tr>';
    }).join('');
    var rows = document.getElementById('inv-rows');
    if(!v.invites.length){ rows.innerHTML='<tr><td colspan="3" class="empty">No invites yet.</td></tr>'; return; }
    rows.innerHTML = v.invites.map(function(i){
      return '<tr class="inv-row"><td><span class="char">'+esc(i.email)+'</span></td>'
        + '<td>'+(i.registered ? '<span class="dot on"></span>signed up' : '<span class="dot off"></span>not yet')+'</td>'
        + '<td><button class="act-btn" data-remove="'+esc(i.email)+'">Remove</button></td></tr>';
    }).join('');
  }

  function render(d){
    document.getElementById('t-online').textContent = d.online;
    document.getElementById('t-playing').textContent = d.playing;
    document.getElementById('t-conn').textContent = d.connections;
    document.getElementById('t-total').textContent = d.totalSessions;
    document.getElementById('t-lich').textContent = d.lichPortsInUse;
    document.getElementById('t-uptime').textContent = fmtDur(d.uptimeSec*1000);
    document.getElementById('foot-push').textContent = 'push: ' + (d.push ? 'ready' : 'off');
    renderDisk(d.disk);
    renderRewards(d.rewards);
    renderLichUpdate(d.lichUpdate);
    renderSecurity(d.security);
    renderInvites(d.invites);
    renderAccounts(d.accounts);
    var st = document.getElementById('status');
    st.className='status'; st.innerHTML='live · <b>updated ' + new Date().toLocaleTimeString() + '</b>';

    var rows = document.getElementById('rows');
    if(!d.sessions.length){ rows.innerHTML='<tr><td colspan="5" class="empty">No active sessions.</td></tr>'; return; }
    var now = d.now || Date.now();
    rows.innerHTML = d.sessions.map(function(s){
      var name = s.charName ? '<span class="char">'+esc(s.charName)+'</span>' : '<span class="char anon">(logging in…)</span>';
      var dot = '<span class="dot '+(s.gameConnected?'on':'off')+'"></span>'+(s.gameConnected?'connected':'idle');
      var flags = '';
      if(s.keepAlive) flags += '<span class="badge paid">keep-alive</span> ';
      if(s.detached) flags += '<span class="badge detached">detached</span>';
      return '<tr><td>'+name+'</td><td>'+dot+'</td><td>'+s.clients+'</td><td>'+fmtDur(now-s.connectedAt)+'</td><td>'+(flags||'—')+'</td></tr>';
    }).join('');
  }

  // Two-step: the first click arms, the second runs. Same reasoning as the inline
  // confirms in the app — a destructive action shouldn't be one stray click away,
  // and a modal is more ceremony than this needs.
  var pruneArmed = false;
  (function wirePrune(){
    var btn = document.getElementById('prune-btn'), msg = document.getElementById('prune-msg');
    btn.onclick = function(){
      if(!pruneArmed){
        pruneArmed = true; btn.textContent = 'Confirm prune'; btn.className = 'prune-btn confirm';
        msg.textContent = 'deletes logs past their retention';
        setTimeout(function(){
          if(!pruneArmed) return;
          pruneArmed = false; btn.textContent = 'Prune now'; btn.className = 'prune-btn'; msg.textContent = '';
        }, 5000);
        return;
      }
      pruneArmed = false;
      btn.disabled = true; btn.textContent = 'Pruning…'; btn.className = 'prune-btn'; msg.textContent = '';
      fetch('/admin/prune', { method:'POST', headers:{ 'Authorization':'Bearer '+localStorage.getItem(TOKEN_LS) } })
        .then(function(r){ return r.json(); })
        .then(function(d){
          msg.textContent = d.ok
            ? 'reclaimed ' + fmtBytes(d.bytes) + ' from ' + d.removed + ' file(s)'
            : (d.error || 'failed');
          poll();
        })
        .catch(function(){ msg.textContent = 'failed'; })
        .then(function(){ btn.disabled = false; btn.textContent = 'Prune now'; });
    };
  })();

  // Runs every user who has it on. No confirm step: a second run claims the same
  // rewards again, which the game treats as a no-op, and refreshes the inventory.
  // It does log every character in, which is why a character connected here is skipped.
  (function wireRewards(){
    var btn = document.getElementById('loot-btn'), msg = document.getElementById('loot-msg');
    btn.onclick = function(){
      btn.disabled = true; btn.textContent = 'Starting…'; msg.textContent = '';
      fetch('/admin/rewards', { method:'POST', headers:{ 'Authorization':'Bearer '+localStorage.getItem(TOKEN_LS) } })
        .then(function(r){ return r.json(); })
        .then(function(d){ msg.textContent = d.ok ? (d.queued ? 'started for ' + d.queued + ' user(s)' : 'already running (or nobody has it on)') : (d.error || 'failed'); poll(); })
        .catch(function(){ msg.textContent = 'failed'; })
        .then(function(){ btn.disabled = false; btn.textContent = 'Run now'; });
    };
  })();

  (function wireLichUpdate(){
    var btn = document.getElementById('lu-btn'), msg = document.getElementById('lu-msg');
    var auth = function(){ return { 'Authorization':'Bearer '+localStorage.getItem(TOKEN_LS), 'Content-Type':'application/json' }; };
    btn.onclick = function(){
      btn.disabled = true; btn.textContent = 'Dispatching…'; msg.textContent = '';
      fetch('/admin/lich-check', { method:'POST', headers:auth() })
        .then(function(r){ return r.json(); })
        .then(function(d){ msg.textContent = d.ok ? 'dispatched' : (d.error || 'failed'); poll(); })
        .catch(function(){ msg.textContent = 'failed'; })
        .then(function(){ btn.disabled = false; btn.textContent = 'Check Lich now'; });
    };
    document.getElementById('lu-pending').onclick = function(e){
      var b = e.target && e.target.closest ? e.target.closest('button[data-target]') : null;
      if(!b) return;
      var on = b.getAttribute('data-hold') === '1';
      b.disabled = true; b.textContent = on ? 'Holding…' : 'Resuming…'; msg.textContent = '';
      fetch('/maintenance/hold', { method:'POST', headers:auth(), body: JSON.stringify({ hold: on, target: b.getAttribute('data-target') }) })
        .then(function(r){ return r.json(); })
        .then(function(d){ msg.textContent = d.ok ? (on ? 'held' : 'rescheduled') : (d.error || 'failed'); })
        .catch(function(){ msg.textContent = 'failed'; })
        .then(function(){ poll(); });
    };
  })();

  function renderAccounts(list){
    if(!list) return;
    var on = list.filter(function(a){ return a.keepAlive; }).length;
    document.getElementById('acct-count').textContent = '· ' + on + ' of ' + list.length + ' on';
    var rows = document.getElementById('acct-rows');
    if(!list.length){ rows.innerHTML='<tr><td colspan="3" class="empty">No accounts yet.</td></tr>'; return; }
    rows.innerHTML = list.map(function(a){
      var state = a.keepAlive ? '<span class="dot on"></span>on' + (a.viaPlan ? ' (plan)' : '') : '<span class="dot off"></span>off';
      var btn = a.viaPlan ? '' : '<button class="act-btn'+(a.keepAlive?' on':'')+'" data-acct="'+esc(a.id)+'" data-on="'+(a.keepAlive?'0':'1')+'">'
        + (a.keepAlive ? 'Turn off' : 'Turn on') + '</button>';
      return '<tr class="inv-row"><td><span class="char">'+esc(a.email)+'</span></td><td>'+state+'</td><td>'+btn+'</td></tr>';
    }).join('');
  }

  (function wireAccounts(){
    var msg = document.getElementById('acct-msg');
    document.getElementById('acct-rows').onclick = function(e){
      var t = e.target; if(!t || !t.getAttribute) return;
      var id = t.getAttribute('data-acct'); if(!id) return;
      var on = t.getAttribute('data-on') === '1';
      t.disabled = true; msg.textContent = '';
      fetch('/admin/keepalive', { method:'POST', body: JSON.stringify({ id: id, on: on }),
        headers:{ 'Authorization':'Bearer '+localStorage.getItem(TOKEN_LS), 'Content-Type':'application/json' } })
        .then(function(r){ return r.json(); })
        .then(function(d){ if(d.ok) renderAccounts(d.accounts); else { msg.textContent = d.error || 'failed'; t.disabled = false; } })
        .catch(function(){ msg.textContent = 'failed'; t.disabled = false; });
    };
  })();

  (function wireInvites(){
    var input = document.getElementById('inv-email'), btn = document.getElementById('inv-btn'), msg = document.getElementById('inv-msg');
    var send = function(email, action){
      msg.textContent = '';
      return fetch('/admin/invites', { method:'POST', body: JSON.stringify({ email: email, action: action }),
        headers:{ 'Authorization':'Bearer '+localStorage.getItem(TOKEN_LS), 'Content-Type':'application/json' } })
        .then(function(r){ return r.json(); })
        .then(function(d){ if(d.ok){ renderInvites(d); } else { msg.textContent = d.error || 'failed'; } return d; })
        .catch(function(){ msg.textContent = 'failed'; return { ok:false }; });
    };
    var add = function(){
      var email = input.value.trim(); if(!email) return;
      btn.disabled = true;
      send(email, 'add').then(function(d){ if(d.ok){ input.value=''; msg.textContent = 'invited ' + email; } btn.disabled = false; });
    };
    btn.onclick = add;
    input.onkeydown = function(e){ if(e.key === 'Enter') add(); };
    document.getElementById('inv-rows').onclick = function(e){
      var email = e.target && e.target.getAttribute && e.target.getAttribute('data-remove');
      if(email) send(email, 'remove');
    };
    document.getElementById('req-rows').onclick = function(e){
      var t = e.target; if(!t || !t.getAttribute) return;
      var ok = t.getAttribute('data-approve'), no = t.getAttribute('data-decline');
      if(ok) send(ok, 'approve').then(function(d){ if(d.ok) msg.textContent = 'invited ' + ok; });
      else if(no) send(no, 'decline');
    };
  })();

  function poll(){
    var token = localStorage.getItem(TOKEN_LS);
    if(!token){ showGate(); return; }
    fetch('/admin/stats',{ headers:{ 'Authorization':'Bearer '+token } })
      .then(function(r){
        if(r.status===401||r.status===403){ localStorage.removeItem(TOKEN_LS); showGate('Session expired — sign in again.'); throw new Error('auth'); }
        if(!r.ok) throw new Error('http '+r.status);
        return r.json();
      })
      .then(render)
      .catch(function(e){
        if(String(e.message)==='auth')return;
        var st=document.getElementById('status'); st.className='status err'; st.innerHTML='<b>offline</b> · retrying…';
      });
  }

  function start(){ showDash(); poll(); if(timer)clearInterval(timer); timer=setInterval(poll,4000); }

  function login(){
    var email=emailInput.value.trim(), pass=passInput.value;
    if(!email||!pass){ gateErr.textContent='Enter your email and password.'; return; }
    gateErr.textContent='Signing in…';
    fetch('/admin/login',{ method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({email:email,password:pass}) })
      .then(function(r){ return r.json().then(function(d){ return {ok:r.ok,d:d}; }); })
      .then(function(res){
        if(res.d && res.d.ok && res.d.token){ localStorage.setItem(TOKEN_LS,res.d.token); passInput.value=''; start(); }
        else { gateErr.textContent=(res.d && res.d.error) || 'Sign in failed.'; }
      })
      .catch(function(){ gateErr.textContent='Server unreachable.'; });
  }

  document.getElementById('go').onclick=login;
  passInput.addEventListener('keydown',function(e){ if(e.key==='Enter')login(); });
  emailInput.addEventListener('keydown',function(e){ if(e.key==='Enter')passInput.focus(); });
  document.getElementById('signout').onclick=function(){ localStorage.removeItem(TOKEN_LS); showGate(); };

  if(localStorage.getItem(TOKEN_LS)) start(); else showGate();
})();
</script>
</body>
</html>`
