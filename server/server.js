#!/usr/bin/env node
// V.I.C.T.O.R. Server — agent som körs på den dedikerade servern.
// Visar system, nätverk och lyssnande portar, och sköter spelservrar via SteamCMD (installera, uppdatera, starta, stoppa).
// Inga beroenden: bara Node.js (18.15 eller nyare). Start:  node server.js   → panelen finns på http://<serverns-ip>:8787
'use strict';
const http = require('http'), https = require('https'), fs = require('fs'), path = require('path'), os = require('os'),
      crypto = require('crypto'), dgram = require('dgram'), { spawn, execFile } = require('child_process');

const VERSION = '1.4.0';   // V.I.C.T.O.R. Servers egen version; pack.ps1 skriver den till version.json för uppdateringsknappen
const WIN = process.platform === 'win32', SERVICE = process.argv.includes('--service');   // --service: startad av autostarten, utan fönster
// Windows egen tar (klarar zip); Git för Windows tar tolkar C: som en fjärrdator om den råkar ligga först i PATH
const TAR = WIN ? path.join(process.env.SystemRoot || 'C:\\Windows','System32', 'tar.exe') : 'tar';
const ROOT = __dirname, PUB = path.join(ROOT, 'public'), DATA = path.join(ROOT, 'data'), LOGS = path.join(DATA, 'logs');
fs.mkdirSync(LOGS, { recursive: true });
const CFG_FILE = path.join(DATA, 'config.json');
const PORT = +(process.env.VICTOR_PORT || 8787), BIND = process.env.VICTOR_BIND || '0.0.0.0';

// ------------------------------------------------------------------ sparad konfiguration
let cfg = { pass: null, steamcmd: '', serversDir: path.join(DATA, 'servers'), servers: [] };
try { Object.assign(cfg, JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'))); } catch { /* första start */ }
const save = () => { fs.writeFileSync(CFG_FILE + '.tmp', JSON.stringify(cfg, null, 2)); fs.renameSync(CFG_FILE + '.tmp', CFG_FILE); };

const hashPw = (pw, salt = crypto.randomBytes(16).toString('hex')) => ({ salt, hash: crypto.scryptSync(pw, salt, 32).toString('hex') });
const checkPw = pw => { if (!cfg.pass) return false;
  const h = crypto.scryptSync(String(pw), cfg.pass.salt, 32); return crypto.timingSafeEqual(h, Buffer.from(cfg.pass.hash, 'hex')); };

// node server.js --set-password <lösenord>   (för en server utan skärm, där man inte kan öppna panelen lokalt första gången)
const spw = process.argv.indexOf('--set-password');
if (spw > 0) {
  const pw = process.argv[spw + 1];
  if (!pw || pw.length < 8) { console.error('Lösenordet måste vara minst 8 tecken.'); process.exit(1); }
  cfg.pass = hashPw(pw); save(); console.log('Lösenordet är sparat.'); process.exit(0);
}

// ------------------------------------------------------------------ små hjälpare
const run = (cmd, args, opts = {}) => new Promise(res => {
  execFile(cmd, args, { windowsHide: true, timeout: 20000, maxBuffer: 16 << 20, ...opts }, (err, out) => res(err ? '' : String(out)));
});
const tail = (file, lines = 200) => { try {
  const st = fs.statSync(file), n = Math.min(st.size, 96 * 1024), b = Buffer.alloc(n), fd = fs.openSync(file, 'r');
  fs.readSync(fd, b, 0, n, st.size - n); fs.closeSync(fd);
  return b.toString('utf8').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split(/\r?\n/).slice(-lines).join('\n');
} catch { return ''; } };
const alive = pid => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// ------------------------------------------------------------------ system + nätverk
let cpuPrev = null, cpuPct = 0, cpuAvg = 0;   // cpuAvg: utjämnat över ungefär en minut, för varningar
function sampleCpu() {
  let idle = 0, total = 0;
  for (const c of os.cpus()) { for (const k in c.times) total += c.times[k]; idle += c.times.idle; }
  if (cpuPrev && total > cpuPrev.total) cpuPct = 100 * (1 - (idle - cpuPrev.idle) / (total - cpuPrev.total));
  cpuPrev = { idle, total }; cpuAvg += (cpuPct - cpuAvg) * 0.07;
}
// Totalt mottaget/skickat sedan start. Windows: "netstat -e" (raden med två stora tal, oberoende av språk). Linux: /proc/net/dev.
async function netTotals() {
  if (WIN) {
    const m = (await run('netstat', ['-e'])).split(/\r?\n/).map(l => l.match(/\s(\d+)\s+(\d+)\s*$/)).find(Boolean);
    return m ? { rx: +m[1], tx: +m[2] } : null;
  }
  try {
    let rx = 0, tx = 0;
    for (const l of fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2)) {
      const [name, rest] = l.split(':'); if (!rest || name.trim() === 'lo') continue;
      const f = rest.trim().split(/\s+/); rx += +f[0]; tx += +f[8];
    }
    return { rx, tx };
  } catch { return null; }
}
const net = { rx: 0, tx: 0, rxRate: 0, txRate: 0, hist: [], since: Date.now(), rx0: null, tx0: null };
let netPrev = null;
async function sampleNet() {
  const t = await netTotals(), now = Date.now(); if (!t) return;
  if (netPrev && now > netPrev.at) {
    const dt = (now - netPrev.at) / 1000;
    // räknarna kan slå runt (32 bitar på Windows) eller nollställas: hoppa över det provet
    if (t.rx >= netPrev.rx && t.tx >= netPrev.tx) {
      net.rxRate = (t.rx - netPrev.rx) / dt; net.txRate = (t.tx - netPrev.tx) / dt;
      net.rx += t.rx - netPrev.rx; net.tx += t.tx - netPrev.tx;
    }
    net.hist.push([Math.round(net.rxRate), Math.round(net.txRate)]); if (net.hist.length > 90) net.hist.shift();
  }
  netPrev = { ...t, at: now };
}
function localIps() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces()))
    for (const a of list) if (!a.internal && a.family === 'IPv4') out.push({ name, ip: a.address });
  return out;
}
let pubIp = { ip: null, at: 0 };
function publicIp() {   // den adress omvärlden ser; frågas högst var tionde minut
  if (Date.now() - pubIp.at < 600000) return;
  pubIp.at = Date.now();
  https.get('https://api.ipify.org', { timeout: 6000 }, r => { let d = ''; r.on('data', c => d += c);
    r.on('end', () => { if (/^[\d.:a-f]+$/i.test(d.trim())) pubIp.ip = d.trim(); }); }).on('error', () => {}).on('timeout', function () { this.destroy(); });
}
async function disk() {
  try { fs.mkdirSync(cfg.serversDir, { recursive: true }); const s = await fs.promises.statfs(cfg.serversDir);
    return { total: s.blocks * s.bsize, free: s.bavail * s.bsize }; } catch { return null; }
}

// Lyssnande portar: vad den här maskinen tar emot anslutningar på. Säger inget om routern släpper in trafik utifrån.
let ports = { list: [], at: 0 }, portsBusy = false;
async function samplePorts() {
  if (portsBusy || Date.now() - ports.at < 12000) return;
  portsBusy = true;
  try {
    const list = [];
    if (WIN) {
      const [ns, tl] = await Promise.all([run('netstat', ['-ano']), run('tasklist', ['/fo', 'csv', '/nh'])]);
      const names = new Map();
      for (const l of tl.split(/\r?\n/)) { const m = l.match(/^"([^"]+)","(\d+)"/); if (m) names.set(+m[2], m[1]); }
      for (const l of ns.split(/\r?\n/)) {
        const f = l.trim().split(/\s+/); if (f[0] !== 'TCP' && f[0] !== 'UDP') continue;
        if (f[0] === 'TCP' && !/:0$/.test(f[2])) continue;   // bara lyssnande (fjärradress …:0), inte pågående anslutningar
        const pid = +f[f.length - 1], i = f[1].lastIndexOf(':');
        list.push({ proto: f[0], addr: f[1].slice(0, i), port: +f[1].slice(i + 1), pid, name: names.get(pid) || '' });
      }
    } else {
      for (const l of (await run('ss', ['-H', '-tulnp'])).split('\n')) {
        const f = l.trim().split(/\s+/); if (f.length < 5) continue;
        const i = f[4].lastIndexOf(':'), m = l.match(/users:\(\("([^"]+)",pid=(\d+)/);
        list.push({ proto: f[0].toUpperCase(), addr: f[4].slice(0, i), port: +f[4].slice(i + 1), pid: m ? +m[2] : 0, name: m ? m[1] : '' });
      }
    }
    // samma port på IPv4 och IPv6 visas som en rad; "öppen mot nätet" om den inte bara lyssnar lokalt
    const seen = new Map();
    for (const p of list) {
      if (!p.port) continue;
      const local = /^(127\.|\[?::1\]?$)/.test(p.addr), k = p.proto + p.port, o = seen.get(k);
      if (o) { if (!local) o.local = false; } else seen.set(k, { proto: p.proto, port: p.port, pid: p.pid, name: p.name, local });
    }
    ports = { list: [...seen.values()].sort((a, b) => a.port - b.port || a.proto.localeCompare(b.proto)), at: Date.now() };
  } finally { portsBusy = false; }
}

// ------------------------------------------------------------------ spelservrar
// Mallarna är startförslag: kommandon och portar går att ändra i panelen efter att servern lagts till.
const TEMPLATES = [
  { key: 'valheim', name: 'Valheim', appId: 896660, port: 2456, queryPort: 2457, backup: 'saves',
    win: 'valheim_server.exe -nographics -batchmode -name "Min server" -port 2456 -world "Dedicated" -password "byt-mig" -public 0 -savedir "saves"',
    linux: './valheim_server.x86_64 -nographics -batchmode -name "Min server" -port 2456 -world "Dedicated" -password "byt-mig" -public 0 -savedir "saves"' },
  { key: 'cs2', name: 'Counter-Strike 2', appId: 730, port: 27015, queryPort: 27015,
    win: 'game\\bin\\win64\\cs2.exe -dedicated -port 27015 +map de_dust2',
    linux: './game/bin/linuxsteamrt64/cs2 -dedicated -port 27015 +map de_dust2' },
  { key: 'palworld', name: 'Palworld', appId: 2394010, port: 8211, queryPort: 0, backup: 'Pal/Saved',
    win: 'PalServer.exe -port=8211', linux: './PalServer.sh -port=8211' },
  { key: 'rust', name: 'Rust', appId: 258550, port: 28015, queryPort: 28016, backup: 'server',
    win: 'RustDedicated.exe -batchmode +server.port 28015 +server.queryport 28016 +server.identity "victor" +server.hostname "Min server" +server.maxplayers 20 +server.worldsize 3000',
    linux: './RustDedicated -batchmode +server.port 28015 +server.queryport 28016 +server.identity "victor" +server.hostname "Min server" +server.maxplayers 20 +server.worldsize 3000' },
  { key: '7dtd', name: '7 Days to Die', appId: 294420, port: 26900, queryPort: 26900,
    win: '7DaysToDieServer.exe -quit -batchmode -nographics -configfile=serverconfig.xml -dedicated',
    linux: './7DaysToDieServer.x86_64 -quit -batchmode -nographics -configfile=serverconfig.xml -dedicated' },
];
const rt = new Map();   // körtidsläge per server: { job, jobText, query, latest, checkedAt, stopping }
const R = id => { if (!rt.has(id)) rt.set(id, {}); return rt.get(id); };
const sdir = s => s.dir || path.join(cfg.serversDir, s.id);
const gameLog = s => path.join(LOGS, s.id + '-game.log'), steamLog = s => path.join(LOGS, s.id + '-steam.log');

function installedBuild(s) {
  try { const m = fs.readFileSync(path.join(sdir(s), 'steamapps', `appmanifest_${s.appId}.acf`), 'utf8').match(/"buildid"\s+"(\d+)"/); return m ? m[1] : null; }
  catch { return null; }
}
function steamcmdPath() {
  const c = [cfg.steamcmd, path.join(DATA, 'steamcmd', WIN ? 'steamcmd.exe' : 'steamcmd.sh'), WIN ? 'C:\\steamcmd\\steamcmd.exe' : '/usr/games/steamcmd', '/usr/bin/steamcmd'];
  return c.find(p => p && fs.existsSync(p)) || null;
}
function steamJob(s, args, label) {   // kör SteamCMD i bakgrunden och skriv allt till serverns steam-logg
  const sc = steamcmdPath(), r = R(s.id);
  if (!sc) throw new Error('SteamCMD är inte installerat. Installera det under Inställningar.');
  if (r.job) throw new Error('SteamCMD arbetar redan med den här servern.');
  const log = fs.openSync(steamLog(s), 'w');
  const child = spawn(sc, args, { windowsHide: true, stdio: ['ignore', log, log] });
  r.job = label; r.jobText = '';
  return new Promise(res => {
    const done = code => { try { fs.closeSync(log); } catch { } r.job = null; res(code); };
    child.on('error', () => done(-1)); child.on('exit', done);
  });
}
async function updateServer(s) {
  if (alive(s.pid)) throw new Error('Stoppa servern innan den uppdateras.');
  fs.mkdirSync(sdir(s), { recursive: true });
  const code = await steamJob(s, ['+force_install_dir', sdir(s), '+login', 'anonymous', '+app_update', String(s.appId), 'validate', '+quit'], 'update');
  const r = R(s.id), ok = /Success! App '\d+' (fully installed|already up to date)/.test(tail(steamLog(s), 60));
  r.jobText = ok ? 'Klar' : `SteamCMD avslutades utan att bekräfta installationen (kod ${code}). Se loggen.`;
  if (ok) r.latest = installedBuild(s);
}
async function checkServer(s) {   // senaste version hos Steam, jämförs med den installerade
  await steamJob(s, ['+login', 'anonymous', '+app_info_update', '1', '+app_info_print', String(s.appId), '+quit'], 'check');
  const out = fs.readFileSync(steamLog(s), 'utf8'), i = out.indexOf('"branches"'), j = out.indexOf('"public"', i),
        m = i >= 0 && j >= 0 ? out.slice(j, j + 400).match(/"buildid"\s+"(\d+)"/) : null, r = R(s.id);
  r.latest = m ? m[1] : null; r.checkedAt = Date.now();
  r.jobText = m ? '' : 'Kunde inte läsa versionen från Steam. Se loggen.';
}
function startServer(s) {
  if (alive(s.pid)) throw new Error('Servern är redan igång.');
  if (R(s.id).job) throw new Error('Vänta tills pågående arbete (SteamCMD eller säkerhetskopia) är klart.');
  if (!s.cmd) throw new Error('Inget startkommando är angivet.');
  if (!fs.existsSync(sdir(s))) throw new Error('Servern är inte installerad än.');
  // Utskriften styrs till loggfilen av skalet självt. På Linux får servern ett eget processträd och fortsätter gå om
  // agenten startas om. På Windows går det inte ihop med loggning (en fristående process tappar sin utskrift), så där
  // delar servern konsol med agenten: stängs agentens fönster med Ctrl+C kan spelservrarna följa med.
  const child = spawn(`${s.cmd} > "${gameLog(s)}" 2>&1`, { cwd: sdir(s), shell: true, detached: !WIN, windowsHide: true, stdio: 'ignore' });
  child.on('error', () => {}); child.unref();
  s.pid = child.pid; s.startedAt = Date.now(); s.wanted = true; R(s.id).query = null; R(s.id).stopping = false; save();   // wanted: ska vara igång, så ett oväntat stopp kan upptäckas
}
function stopServer(s) {
  s.wanted = false;
  if (!alive(s.pid)) { s.pid = 0; save(); return; }
  const pid = s.pid, r = R(s.id); r.stopping = true; save();
  if (WIN) execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
  else {
    try { process.kill(-pid, 'SIGTERM'); } catch { }
    setTimeout(() => { if (alive(pid)) try { process.kill(-pid, 'SIGKILL'); } catch { } }, 15000);
  }
}
// "Är den online?": frågar servern själv med Steams A2S_INFO över UDP, som serverlistan i Steam gör.
function a2sAsk(port, head, type, parse, first = Buffer.alloc(0)) {   // skickar en förfrågan, svarar på en eventuell utmaning och tolkar svaret
  return new Promise(res => {
    const sock = dgram.createSocket('udp4');
    const end = v => { clearTimeout(t); try { sock.close(); } catch { } res(v); }, t = setTimeout(() => end(null), 1500);
    sock.on('error', () => end(null));
    sock.on('message', b => {
      if (b.length >= 9 && b[4] === 0x41) return sock.send(Buffer.concat([head, b.subarray(5, 9)]), port, '127.0.0.1');   // utmaning: fråga igen
      if (b.length < 6 || b[4] !== type) return;
      try { end(parse(b)); } catch { end(null); }
    });
    sock.send(Buffer.concat([head, first]), port, '127.0.0.1');
  });
}
const cstr = (b, i) => { const e = b.indexOf(0, i), z = e < 0 ? b.length : e; return [b.toString('utf8', i, z), z + 1]; };
const a2s = port => a2sAsk(port, Buffer.concat([Buffer.from([255, 255, 255, 255, 0x54]), Buffer.from('Source Engine Query\0')]), 0x49, b => {
  let i = 6, name, map; [name, i] = cstr(b, i); [map, i] = cstr(b, i); [, i] = cstr(b, i); [, i] = cstr(b, i); i += 2;
  return { name, map, players: b[i], max: b[i + 1] };
});
// Vilka som är anslutna: namn, poäng och hur länge de varit inne (A2S_PLAYER). Alla spel svarar inte på den.
const a2sPlayers = port => a2sAsk(port, Buffer.from([255, 255, 255, 255, 0x55]), 0x44, b => {
  const n = b[5], list = []; let i = 6;
  for (let k = 0; k < n && i < b.length; k++) { let name; i++; [name, i] = cstr(b, i); if (i + 8 > b.length) break;
    list.push({ name: name.slice(0, 60), score: b.readInt32LE(i), secs: Math.round(b.readFloatLE(i + 4)) }); i += 8; }
  return list;
}, Buffer.from([255, 255, 255, 255]));   // spelarfrågan börjar alltid med en tom utmaning
// Spel utan A2S men med en egen väg att läsa antal spelare. Svarar i samma form som a2s(): { name, map, players, max }.
// Satisfactory: ett anrop till serverns HTTPS-API (självsignerat certifikat). Ger { status, json } eller null.
function sfCall(s, fn, data, token, timeout = 3000) {
  const host = ((s.cmd || '').match(/-Multihome=([\d.]+)/i) || [])[1] || '127.0.0.1', port = s.port || 7777;
  return new Promise(res => {
    const body = JSON.stringify(data ? { function: fn, data } : { function: fn });
    const q = https.request({ host, port, path: '/api/v1', method: 'POST', rejectUnauthorized: false, timeout,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...(token ? { Authorization: 'Bearer ' + token } : {}) } }, p => {
      let t = ''; p.on('data', d => { t += d; if (t.length > 65536) q.destroy(); });
      p.on('end', () => { try { res({ status: p.statusCode, json: JSON.parse(t || '{}') }); } catch { res({ status: p.statusCode, json: {} }); } });
    });
    q.on('error', () => res(null)); q.on('timeout', () => q.destroy()); q.end(body);
  });
}
const STATUS = {
  // Satisfactory: serverns HTTPS-API. Har servern ett anslutningslösenord krävs det, eller adminlösenordet.
  1690800: { needsPassword: true,
  // Ordnad avstängning: sparar världen och ber servern stänga sig själv. Kräver adminlösenordet. Ger en beskrivning, eller '' om det inte gick.
  async shutdown(s) {
    if (!s.statusPassword) return '';
    const a = await sfCall(s, 'PasswordLogin', { MinimumPrivilegeLevel: 'Administrator', Password: s.statusPassword });
    const tok = a && a.json.data && a.json.data.authenticationToken; if (!tok) return '';
    const sv = await sfCall(s, 'SaveGame', { SaveName: 'victor_' + stamp() }, tok, 120000);
    const saved = !!sv && sv.status < 300;
    await sfCall(s, 'Shutdown', null, tok, 10000);
    return saved ? 'sparades och stängdes ordnat' : 'stängdes ordnat (sparningen bekräftades inte)';
  },
  async ask(s) {
    const r = R(s.id), call = (fn, data, token) => sfCall(s, fn, data, token);
    const login = async () => {
      const tries = s.statusPassword ? [['PasswordLogin', { MinimumPrivilegeLevel: 'Client', Password: s.statusPassword }], ['PasswordLogin', { MinimumPrivilegeLevel: 'Administrator', Password: s.statusPassword }]]
                                     : [['PasswordlessLogin', { MinimumPrivilegeLevel: 'Client' }]];
      for (const [fn, d] of tries) { const a = await call(fn, d); const tok = a && a.json.data && a.json.data.authenticationToken; if (tok) return tok;
        if (a && a.json.errorCode) r.statusError = a.json.errorCode === 'passwordless_login_not_possible' ? 'Servern har ett lösenord. Ange det under Ändra för att se antal spelare.'
          : a.json.errorCode === 'wrong_password' ? 'Lösenordet för statusfrågan stämmer inte.' : a.json.errorMessage || a.json.errorCode; }
      return null;
    };
    if (!r.sfToken) r.sfToken = await login();
    if (!r.sfToken) return null;
    let a = await call('QueryServerState', null, r.sfToken);
    if (a && a.status === 401) { r.sfToken = await login(); a = r.sfToken ? await call('QueryServerState', null, r.sfToken) : null; }
    const g = a && a.json.data && a.json.data.serverGameState; if (!g) return null;
    r.statusError = '';
    return { name: g.activeSessionName || s.name, map: g.techTier != null ? 'Nivå ' + g.techTier : '', players: g.numConnectedPlayers | 0, max: g.playerLimit | 0 };
  } },
  // Return to Moria: servern skriver Moria/Saved/Config/Status.json med t.ex. "Players": "2/8" när något ändras.
  3349480: { ask(s) {
    try { const f = path.join(sdir(s), 'Moria', 'Saved', 'Config', 'Status.json');
      if (fs.statSync(f).mtimeMs < (s.startedAt || 0) - 5000) return null;   // gammal fil från förra körningen
      const j = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, '')), m = String(j.Players || '').match(/(\d+)\s*\/\s*(\d+)/);
      if (!m || String(j.Status).toLowerCase() !== 'running') return null;
      return { name: j.WorldName || s.name, map: j.InviteCode ? 'Kod ' + j.InviteCode : '', players: +m[1], max: +m[2] };
    } catch { return null; }
  } },
};
// Spel som skriver anslutningar i sin egen logg: panelen läser loggen löpande och vet vilka som är inne, även när
// spelet inte själv lämnar ut någon spelarlista. Satisfactory (Unreal): "AddClientConnection ... Name: IpConnection_N",
// strax efter "Join succeeded: <namn>", och "UNetConnection::Close ... Name: IpConnection_N" när spelaren lämnar.
const JOINLOG = {
  1690800: { file: s => path.join(sdir(s), 'FactoryGame', 'Saved', 'Logs', 'FactoryGame.log'),
    add: /AddClientConnection: Added client connection: .*?Name: (IpConnection_\d+)/, join: /LogNet: Join succeeded: (.+?)\s*$/,
    leave: /UNetConnection::Close: .*?Name: (IpConnection_\d+)/ },
};
const logTime = l => { const m = l.match(/^\[(\d{4})\.(\d\d)\.(\d\d)-(\d\d)\.(\d\d)\.(\d\d)/); return m ? Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : Date.now(); };
function trackJoins(s) {   // läser det som tillkommit i loggen sedan förra gången
  const L = JOINLOG[s.appId], r = R(s.id); if (!L) return;
  let t = r.joins;
  if (!alive(s.pid)) { if (t) t.conns.clear(); return; }
  let st; try { st = fs.statSync(L.file(s)); } catch { return; }
  if (!t || st.size < t.pos || st.birthtimeMs !== t.born) {   // första gången, eller ny loggfil efter omstart: läs om från början utan händelser
    t = r.joins = { pos: Math.max(0, st.size - 20e6), born: st.birthtimeMs, rest: '', pending: null, conns: new Map(), history: (t && t.history) || [], quiet: true };
  }
  if (st.size > t.pos) {
    const fd = fs.openSync(L.file(s), 'r'), buf = Buffer.alloc(Math.min(st.size - t.pos, 32e6));
    try { fs.readSync(fd, buf, 0, buf.length, t.pos); } finally { fs.closeSync(fd); }
    t.pos += buf.length;
    const lines = (t.rest + buf.toString('utf8')).split(/\r?\n/); t.rest = lines.pop();
    for (const l of lines) {
      let m;
      if ((m = l.match(L.add))) t.pending = m[1];
      else if ((m = l.match(L.join)) && t.pending) {
        const p = { name: m[1].slice(0, 60), since: logTime(l) }; t.conns.set(t.pending, p); t.pending = null;
        t.history.unshift({ t: p.since, name: p.name, what: 'join' });
        if (!t.quiet) event(`${p.name} anslöt till ${s.name}.`, 'info', 'players');
      } else if ((m = l.match(L.leave)) && t.conns.has(m[1])) {
        const p = t.conns.get(m[1]), at = logTime(l), mins = Math.round((at - p.since) / 60000); t.conns.delete(m[1]);
        t.history.unshift({ t: at, name: p.name, what: 'leave', mins });
        if (!t.quiet) event(`${p.name} lämnade ${s.name} efter ${mins} min.`, 'info', 'players');
      }
    }
    t.history.length = Math.min(t.history.length, 30);
  }
  t.quiet = false;
  r.players = [...t.conns.values()].map(p => ({ name: p.name, secs: Math.max(0, Math.round((Date.now() - p.since) / 1000)) }));
}
const statusOf = s => !s.queryPort && STATUS[s.appId];
// Windows: spelservern startas via ett skal (cmd) som är barn till agenten. Startas agenten om dör skalet men spelet
// lever vidare. Då letas spelets process upp i serverns mapp och tas över, i stället för att en andra kopia startas
// och krockar om porten. Ger den översta processen som körs från mappen, eller 0.
function findRunning(s) {
  if (!WIN) return Promise.resolve(0);
  const dir = sdir(s).toLowerCase().replace(/[\\/]+$/, '') + '\\';
  // bara spelets egna program (namnet i startkommandot, t.ex. FactoryServer*.exe), inte kvarlämnade hjälpprogram som crashpad_handler
  const m = (s.cmd || '').match(/^\s*(?:"([^"]+)"|(\S+))/), exe = m ? path.basename(m[1] || m[2]).toLowerCase().replace(/\.(exe|bat|cmd)$/, '') : '';
  if (!exe) return Promise.resolve(0);
  return new Promise(res => execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    'Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath } | Select-Object ProcessId,ParentProcessId,ExecutablePath | ConvertTo-Json -Compress'],
    { windowsHide: true, timeout: 20000, maxBuffer: 8 << 20 }, (err, out) => {
      try { const all = [].concat(JSON.parse(out || '[]')), mine = all.filter(p => { const e = String(p.ExecutablePath).toLowerCase(); return e.startsWith(dir) && path.basename(e).startsWith(exe); }),
              ids = new Set(mine.map(p => p.ProcessId)), top = mine.find(p => !ids.has(p.ParentProcessId));
        res(top ? top.ProcessId : 0); } catch { res(0); }
    }));
}
async function adopt(s) {
  const pid = await findRunning(s); if (!pid || cfg.servers.some(o => o !== s && o.pid === pid)) return false;
  s.pid = pid; if (!s.startedAt) s.startedAt = Date.now(); save(); return true;
}
async function sampleServers() {
  for (const s of cfg.servers) {
    const r = R(s.id);
    if (s.pid && !alive(s.pid) && !r.stopping && s.wanted && await adopt(s)) { event(`${s.name} kördes vidare och har tagits över igen.`, 'info', 'info'); continue; }
    if (s.pid && !alive(s.pid)) { s.pid = 0; r.stopping = false; r.query = r.players = null; r.sfToken = null; save(); if (s.wanted && !r.job) crashed(s); }
    if (s.pid && s.queryPort) { r.query = await a2s(s.queryPort); r.players = r.query ? await a2sPlayers(s.queryPort) : null; }
    else if (s.pid && statusOf(s)) { r.query = await Promise.resolve().then(() => statusOf(s).ask(s)).catch(() => null); r.players = null; }
    if (JOINLOG[s.appId]) { try { trackJoins(s); } catch { } }
  }
}
function serverView(s) {
  const r = R(s.id), running = alive(s.pid), installed = installedBuild(s);
  return { id: s.id, name: s.name, appId: s.appId, cmd: s.cmd, port: s.port, queryPort: s.queryPort, dir: sdir(s),
    status: !!statusOf(s), statusNeedsPassword: !!(STATUS[s.appId] && STATUS[s.appId].needsPassword), hasStatusPassword: !!s.statusPassword, statusError: running ? r.statusError || '' : '',
    ready: fs.existsSync(sdir(s)), running, stopping: !!r.stopping && running, startedAt: running ? s.startedAt : 0, pid: running ? s.pid : 0,
    online: running && !!r.query, query: running ? r.query || null : null, players: running && (r.query || r.joins) ? r.players || null : null,
    joins: r.joins ? r.joins.history.slice(0, 10) : null,
    job: r.job || null, jobText: r.jobText || '', installed, latest: r.latest || null, checkedAt: r.checkedAt || 0,
    updateAvailable: !!(installed && r.latest && installed !== r.latest),
    autostart: !!s.autostart, autorestart: !!s.autorestart, autoUpdate: !!s.autoUpdate, restartAt: s.restartAt >= 0 ? s.restartAt : -1,
    backupDir: s.backupDir || '', backupAt: s.backupAt >= 0 ? s.backupAt : -1, backupKeep: s.backupKeep || 7, lastBackup: s.lastBackup || 0, backups: listBackups(s).length };
}

// En spelserver som skulle vara igång har stannat. Med "starta om vid krasch" startas den igen, högst tre gånger på 15 minuter.
function crashed(s) {
  const r = R(s.id), now = Date.now(); r.crashes = (r.crashes || []).filter(t => now - t < 900000); r.crashes.push(now);
  if (cfg.maintenance) return event(`${s.name} har stannat (underhållsläge, startas inte om).`, 'info', 'crash');
  if (s.autorestart && r.crashes.length <= 3) {
    event(`${s.name} stannade oväntat och startas om.`, 'warn', 'crash'); botSay(`💥 **${s.name}** stannade oväntat och startas om.`);
    setTimeout(() => { try { if (!alive(s.pid) && s.wanted) startServer(s); } catch (e) { event(`${s.name} kunde inte startas om: ${e.message}`, 'bad', 'crash'); } }, 10000);
  } else event(`${s.name} har stannat oväntat` + (s.autorestart ? ' flera gånger i rad och startas inte om automatiskt.' : '.'), 'bad', 'crash');
}
// Väntar tills en server har stängts (högst en minut)
// Försöker först stänga ordnat (spelet sparar), och tvingar bara om det inte går eller tar för lång tid.
const stopAndWait = async (s, why = '') => {
  const wait = async n => { for (let i = 0; i < n && alive(s.pid); i++) await new Promise(r => setTimeout(r, 1000)); };
  if (alive(s.pid) && botOn()) {   // varna i Discord; spelar någon får de en minut på sig att hoppa ur
    const q = R(s.id).query, n = q ? q.players : (R(s.id).players || []).length;
    if (n > 0) { R(s.id).stopping = true; await botSay(`⚠️ **${s.name}** stängs om ${BOT_WARN} sekunder${why ? ' (' + why + ')' : ''}. Hoppa ur nu så att inget går förlorat!`);
      await new Promise(r => setTimeout(r, BOT_WARN * 1000)); }
    else botSay(`⏹️ **${s.name}** stängs nu${why ? ' (' + why + ')' : ''}.`);
  }
  const g = alive(s.pid) && STATUS[s.appId] && STATUS[s.appId].shutdown;
  if (g) {
    const r = R(s.id); s.wanted = false; r.stopping = true; save();
    const how = await g(s).catch(() => '');
    if (how) { await wait(90); if (!alive(s.pid)) event(`${s.name} ${how}.`, 'info', 'info'); }
  }
  if (alive(s.pid)) { stopServer(s); await wait(60); }
  if (alive(s.pid)) return; s.pid = 0; R(s.id).stopping = false; save();
};

// ------------------------------------------------------------------ säkerhetskopior av spelvärldar
// Mappen som ska sparas anges per server (relativt till serverns mapp). Kopiorna packas med tar, som finns i både Windows 10+ och Linux.
const BACKUPS = path.join(DATA, 'backups');
const bkSrc = s => s.backupDir ? path.resolve(sdir(s), s.backupDir) : null;
const bkDir = s => path.join(BACKUPS, s.id);
const runP = (cmd, args, timeout = 3600000) => new Promise((ok, fail) => execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 8 << 20 },
  (e, out, err) => e ? fail(new Error(String(err || e.message).trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 300) || 'misslyckades')) : ok(out)));
const stamp = () => { const d = new Date(), z = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`; };
function listBackups(s) {
  try { return fs.readdirSync(bkDir(s)).filter(f => f.endsWith('.tar.gz')).map(f => { const st = fs.statSync(path.join(bkDir(s), f)); return { name: f, size: st.size, time: st.mtimeMs }; })
    .sort((a, b) => b.time - a.time); } catch { return []; }
}
async function backupServer(s, why = '') {
  const src = bkSrc(s), r = R(s.id);
  if (!src) throw new Error('Ingen mapp att säkerhetskopiera är vald för servern.');
  if (!fs.existsSync(src)) throw new Error('Mappen finns inte än: ' + src);
  if (r.job) throw new Error('Servern är upptagen just nu.');
  fs.mkdirSync(bkDir(s), { recursive: true });
  const file = path.join(bkDir(s), stamp() + (why ? '-' + why : '') + '.tar.gz');
  r.job = 'backup';
  try { await runP(TAR, ['-czf', file, '-C', path.dirname(src), path.basename(src)]); }
  catch (e) { fs.rmSync(file, { force: true }); throw new Error('Säkerhetskopian misslyckades: ' + e.message); }
  finally { r.job = null; }
  const keep = Math.max(1, s.backupKeep || 7);
  for (const b of listBackups(s).slice(keep)) fs.rmSync(path.join(bkDir(s), b.name), { force: true });
  s.lastBackup = Date.now(); save();
  return path.basename(file);
}
async function restoreServer(s, name) {
  const b = listBackups(s).find(x => x.name === name), src = bkSrc(s), r = R(s.id);
  if (!b) throw new Error('Säkerhetskopian finns inte.');
  if (!src) throw new Error('Ingen mapp att säkerhetskopiera är vald för servern.');
  if (alive(s.pid)) throw new Error('Stoppa servern innan du återställer.');
  if (r.job) throw new Error('Servern är upptagen just nu.');
  r.job = 'restore';
  const old = src + '.fore-aterstallning';   // det som fanns innan sparas en gång, så att en återställning går att ångra för hand
  try {
    fs.rmSync(old, { recursive: true, force: true });
    if (fs.existsSync(src)) fs.renameSync(src, old);
    try { await runP(TAR, ['-xzf', path.join(bkDir(s), b.name), '-C', path.dirname(src)]); }
    catch (e) { fs.rmSync(src, { recursive: true, force: true }); if (fs.existsSync(old)) fs.renameSync(old, src); throw new Error('Återställningen misslyckades, inget är ändrat: ' + e.message); }
  } finally { r.job = null; }
  event(`${s.name} återställdes till säkerhetskopian ${b.name}.`, 'info', 'info');
}

// ------------------------------------------------------------------ händelser och notiser till telefonen
// Allt viktigt skrivs till events.log (visas i panelen) och kan skickas som notis via ntfy och/eller Discord.
const EVENTS = path.join(LOGS, 'events.log');
let notifyErr = '';
// Typer: crash (spelserver stannar eller startar inte), system (disk, minne), jobs (säkerhetskopia, uppdatering),
// online (servern igång igen, omstart från panelen), info (automatiska starter, uppdateringar, återställningar).
const KINDS = { crash: true, system: true, jobs: true, online: true, info: false, players: false };
const wants = kind => { const e = (cfg.notify && cfg.notify.events) || {}; return e[kind] != null ? !!e[kind] : KINDS[kind]; };
function event(text, level = 'info', kind = 'info') {
  fs.appendFile(EVENTS, `${new Date().toISOString()}\t${level}\t${text.replace(/[\r\n\t]/g, ' ')}\n`, () => {});
  if (wants(kind) && !(cfg.maintenance && kind !== 'online')) notify(text, level).catch(() => {});   // underhållsläge: tyst, utom start/omstart av datorn
}
async function notify(text, level = 'info') {
  const n = cfg.notify || {}, title = os.hostname() + ' · ' + (level === 'bad' ? 'Åtgärd behövs' : level === 'warn' ? 'Varning' : 'Info'), jobs = [];
  const post = (url, obj) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj), signal: AbortSignal.timeout(10000) })
    .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); });
  if (n.ntfy && n.ntfyOn !== false) { const u = new URL(n.ntfy); jobs.push(post(u.origin, { topic: u.pathname.replace(/^\/+|\/+$/g, ''), title, message: text,
    priority: level === 'bad' ? 5 : level === 'warn' ? 4 : 3, tags: [level === 'bad' ? 'rotating_light' : level === 'warn' ? 'warning' : 'information_source'] })); }
  if (n.discord && n.discordOn !== false) jobs.push(post(n.discord, { username: 'V.I.C.T.O.R. Server', content: `**${title}**\n${text}` }));
  if (!jobs.length) return;
  try { await Promise.all(jobs); notifyErr = ''; } catch (e) { notifyErr = e.message; throw e; }
}
const recentEvents = (n = 30) => tail(EVENTS, n).split('\n').filter(Boolean).reverse().map(l => { const [t, level, text] = l.split('\t'); return { t, level, text }; });

// Systemvarningar (disk, minne, processor) som både widgeten och notiserna använder
function sysAlerts(d) {
  const mem = 1 - os.freemem() / os.totalmem(), a = [], add = (level, text, key) => a.push({ level, text, key });
  if (d && d.free / d.total < 0.05) add('bad', `Disken är nästan full: ${Math.round(d.free / 1e9)} GB ledigt.`, 'disk');
  else if (d && d.free / d.total < 0.12) add('warn', `Det börjar bli ont om diskutrymme: ${Math.round(d.free / 1e9)} GB ledigt.`, 'disk');
  if (mem > 0.93) add('bad', `Minnet är nästan slut (${Math.round(mem * 100)} % används).`, 'mem'); else if (mem > 0.85) add('warn', `Högt minnestryck (${Math.round(mem * 100)} % används).`, 'mem');
  if (cpuAvg > 90) add('warn', `Processorn har legat på ${Math.round(cpuAvg)} % en längre stund.`, 'cpu');
  return a;
}
const alerted = new Set();
async function watchSystem() {   // meddelar en allvarlig systemvarning en gång, och igen först när den har gått över
  const bad = sysAlerts(await disk()).filter(x => x.level === 'bad');
  for (const x of bad) if (!alerted.has(x.key)) { alerted.add(x.key); event(x.text, 'bad', 'system'); }
  for (const k of [...alerted]) if (!bad.some(x => x.key === k)) alerted.delete(k);
}

// ------------------------------------------------------------------ Discord-bot: /status och meddelanden i en kanal
// Boten loggar in med sin token över Discords gateway (WebSocket, Node.js 22+) och svarar på /status. Den skriver i den valda
// kanalen när en spelserver startar, ska stängas (med en minuts varning om någon spelar), har uppdaterats eller har kraschat.
const DAPI = 'https://discord.com/api/v10', BOT_WARN = 60;
const bot = { ws: null, hb: null, seq: null, user: '', error: '', ready: false, retry: 0, setupFor: '' };
const botOn = () => { const b = cfg.bot; return !!(b && b.on && b.token && b.channel); };
async function dReq(method, p, data) {
  const r = await fetch(DAPI + p, { method, signal: AbortSignal.timeout(10000), body: data ? JSON.stringify(data) : undefined,
    headers: { Authorization: 'Bot ' + cfg.bot.token, 'Content-Type': 'application/json', 'User-Agent': 'DiscordBot (https://github.com/VBridgemountain/victor, 1)' } });
  if (!r.ok) { const t = await r.text().catch(() => ''); let msg = ''; try { msg = JSON.parse(t).message; } catch { }
    throw new Error(r.status === 401 ? 'Discord godkänner inte token.' : r.status === 403 || r.status === 404 ? 'Boten kommer inte åt kanalen. Kontrollera kanal-ID och att boten är med på servern med rätt att skriva där.' : `Discord svarade ${r.status}${msg ? ': ' + msg : ''}`); }
  return r.status === 204 ? null : r.json();
}
function botSay(text) {
  if (!botOn() || cfg.maintenance) return Promise.resolve();
  return dReq('POST', `/channels/${cfg.bot.channel}/messages`, { content: text, allowed_mentions: { parse: [] } }).then(() => { bot.error = ''; }, e => { bot.error = e.message; });
}
function statusEmbed() {
  const lines = cfg.servers.map(s => {
    const v = serverView(s), names = v.players && v.players.length ? ': ' + v.players.map(p => p.name).filter(Boolean).join(', ') : '';
    const who = v.query ? `${v.query.players}/${v.query.max} spelare` : v.players ? `${v.players.length} spelare` : 'igång';
    const state = v.job === 'update' ? 'uppdateras' : !v.running ? 'av' : v.stopping || v.job === 'stopping' ? 'stängs' : who + names;
    return `${!v.running ? '🔴' : v.job || v.stopping ? '🟡' : '🟢'} **${s.name}**: ${state}${v.updateAvailable ? ' · uppdatering finns' : ''}`;
  });
  const mem = Math.round((1 - os.freemem() / os.totalmem()) * 100);
  return { title: 'Spelservrar', description: (lines.join('\n') || 'Inga spelservrar.').slice(0, 4000), color: 0x3ba55d,
    footer: { text: `Processor ${Math.round(cpuPct)} % · minne ${mem} %` }, timestamp: new Date().toISOString() };
}
function botStop() { clearInterval(bot.hb); const ws = bot.ws; bot.ws = null; bot.ready = false; if (ws) try { ws.close(); } catch { } }
async function botStart() {
  botStop(); if (!cfg.bot || !cfg.bot.on || !cfg.bot.token) return;
  if (typeof WebSocket === 'undefined') { bot.error = 'Boten kräver Node.js 22 eller nyare.'; return; }
  if (bot.setupFor !== cfg.bot.token) {   // registrera /status en gång per token
    try {
      const me = await dReq('GET', '/applications/@me'); bot.user = me.name; cfg.bot.appId = me.id; save();
      await dReq('PUT', `/applications/${me.id}/commands`, [{ name: 'status', description: 'Visa vilka spelservrar som är igång och hur många som spelar', type: 1 }]);
      bot.setupFor = cfg.bot.token;
    } catch (e) { bot.error = e.message; return; }
  }
  const ws = bot.ws = new WebSocket('wss://gateway.discord.gg/?v=10&encoding=json'), send = o => { try { ws.send(JSON.stringify(o)); } catch { } };
  ws.onmessage = ev => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.s != null) bot.seq = m.s;
    if (m.op === 10) { clearInterval(bot.hb); bot.hb = setInterval(() => send({ op: 1, d: bot.seq }), m.d.heartbeat_interval);
      send({ op: 2, d: { token: cfg.bot.token, intents: 0, properties: { os: process.platform, browser: 'victor-server', device: 'victor-server' } } }); }
    else if (m.op === 1) send({ op: 1, d: bot.seq });
    else if (m.op === 7 || m.op === 9) { try { ws.close(); } catch { } }
    else if (m.t === 'READY') { bot.ready = true; bot.error = ''; bot.retry = 0; }
    else if (m.t === 'INTERACTION_CREATE' && m.d.type === 2 && m.d.data && m.d.data.name === 'status')
      fetch(`${DAPI}/interactions/${m.d.id}/${m.d.token}/callback`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ type: 4, data: { embeds: [statusEmbed()], allowed_mentions: { parse: [] } } }) }).catch(() => {});
  };
  ws.onerror = () => {};
  ws.onclose = e => {
    clearInterval(bot.hb); bot.ready = false; if (bot.ws !== ws) return; bot.ws = null;
    if ([4004, 4010, 4011, 4012, 4013, 4014].includes(e.code)) { bot.error = e.code === 4004 ? 'Discord godkänner inte token.' : 'Discord stängde anslutningen (kod ' + e.code + ').'; return; }
    bot.retry = Math.min(bot.retry + 1, 6); setTimeout(() => { if (!bot.ws && cfg.bot && cfg.bot.on) botStart().catch(() => {}); }, 5000 * bot.retry);
  };
}

// ------------------------------------------------------------------ schema: daglig omstart, säkerhetskopia och uppdatering
const ran = new Map();   // vad som redan körts i dag, så att inget körs två gånger
const today = () => new Date().toDateString();
async function scheduler() {
  if (cfg.maintenance) return;
  const now = new Date(), hr = now.getHours();
  for (const s of cfg.servers) {
    const once = (what, fn) => { const k = s.id + what; if (ran.get(k) === today()) return; ran.set(k, today()); fn().catch(e => event(`${s.name}: ${e.message}`, 'bad', 'jobs')); };
    if (s.backupAt >= 0 && s.backupAt === hr && s.backupDir) once('backup', async () => { await backupServer(s, 'daglig'); });
    if (s.restartAt >= 0 && s.restartAt === hr && alive(s.pid)) once('restart', async () => { await stopAndWait(s, 'schemalagd omstart'); startServer(s); event(`${s.name} startades om enligt schemat.`, 'info', 'info'); botSay(`🟢 **${s.name}** är igång igen efter schemalagd omstart.`); });
    if (s.autoUpdate && hr === (s.restartAt >= 0 ? s.restartAt : 5)) once('update', () => autoUpdate(s));
  }
}
// Spelservrar som redan finns på datorn kan läggas i data/import-servers.json (en lista med name, appId, dir, cmd, port,
// queryPort, backupDir). De läggs till när programmet startar, utom de vars mapp redan finns i panelen, och filen döps sedan om.
function importServers() {
  const file = path.join(DATA, 'import-servers.json'); let list;
  try { list = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch (e) { if (e.code !== 'ENOENT') event('import-servers.json kunde inte läsas: ' + e.message, 'warn', 'info'); return; }
  const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase(), added = [];
  for (const b of [].concat(list)) {
    if (!b || !b.name || !(+b.appId > 0) || !b.dir || cfg.servers.some(x => x.dir && same(x.dir, b.dir))) continue;
    cfg.servers.push({ id: crypto.randomBytes(4).toString('hex'), pid: 0, name: String(b.name).slice(0, 60), appId: +b.appId, dir: path.resolve(b.dir),
      cmd: String(b.cmd || '').slice(0, 2000), port: +b.port || 0, queryPort: +b.queryPort || 0, backupDir: String(b.backupDir || ''),
      autostart: false, autorestart: !!b.autorestart, autoUpdate: false, restartAt: -1, backupAt: b.backupDir ? 4 : -1, backupKeep: 7, wanted: false });
    added.push(b.name);
  }
  try { fs.renameSync(file, file + '.inlast'); } catch { }
  if (added.length) { save(); event('Lades till från import-servers.json: ' + added.join(', ') + '.', 'info', 'info'); }
}
async function autoUpdate(s) {   // uppdaterar bara när ingen spelar; tar en säkerhetskopia först
  const r = R(s.id);
  await checkServer(s); const v = serverView(s);
  if (!v.updateAvailable) return;
  if (v.running && v.query && v.query.players > 0) { event(`${s.name} har en uppdatering men ${v.query.players} spelar just nu. Försöker igen i morgon.`, 'warn', 'jobs'); return; }
  const was = v.running;
  if (s.backupDir) await backupServer(s, 'fore-uppdatering');
  if (was) await stopAndWait(s, 'uppdatering');
  await updateServer(s);
  if (r.jobText !== 'Klar') throw new Error('uppdateringen misslyckades: ' + r.jobText);
  if (was) { s.wanted = true; startServer(s); }
  event(`${s.name} uppdaterades till build ${installedBuild(s)}.`, 'info', 'info');
  botSay(`✅ **${s.name}** är uppdaterad till build ${installedBuild(s)}${was ? ' och igång igen' : ''}.`);
}

// ------------------------------------------------------------------ datorn: start, avbrott, omstart och avstängning
// Agenten skriver en livstecken-fil varje minut. Vid start jämförs den med datorns starttid för att se hur länge servern var nere och varför.
const HEART = path.join(DATA, 'heartbeat'), bootTime = Date.now() - os.uptime() * 1000, agentStart = Date.now();
let power = { bootTime, agentStart, downFrom: 0, reason: '' };
function startup() {
  let last = 0; try { last = +fs.readFileSync(HEART, 'utf8') || 0; } catch { }
  const planned = cfg.plannedPower && Date.now() - cfg.plannedPower.at < 30 * 60000 ? cfg.plannedPower : null;
  delete cfg.plannedPower;
  const updated = cfg.updatedFrom && Date.now() - cfg.updatedFrom.at < 30 * 60000 ? cfg.updatedFrom : null; delete cfg.updatedFrom;
  if (updated) { event(updated.version === VERSION ? `V.I.C.T.O.R. Server startade om, men är kvar på version ${VERSION}.` : `V.I.C.T.O.R. Server är uppdaterad från ${updated.version} till ${VERSION}.`, 'info', 'info'); last = 0; }
  for (const s of cfg.servers) if (s.pid && (s.startedAt || 0) < bootTime) s.pid = 0;   // processnummer från före omstarten gäller inte längre
  importServers();
  save();
  const fmt = t => new Date(t).toLocaleString('sv-SE', { dateStyle: 'short', timeStyle: 'short' });
  if (last && bootTime > last) {
    power = { bootTime, agentStart, downFrom: last, reason: planned ? (planned.action === 'restart' ? 'omstart från panelen' : 'avstängning från panelen') : 'oväntad omstart, t.ex. strömavbrott eller Windows-uppdatering' };
    event(`Servern är igång igen. Den var nere från ${fmt(last)} till ${fmt(bootTime)} (${power.reason}).`, planned ? 'info' : 'warn', 'online');
  } else if (last && Date.now() - last > 180000) {
    power = { bootTime, agentStart, downFrom: last, reason: 'programmet var stoppat' };
    event(`V.I.C.T.O.R. Server startades igen efter att ha varit stoppad sedan ${fmt(last)}.`, 'info', 'online');
  }
  // spelservrar som ska starta med datorn, eller som var igång och ska startas om
  const due = cfg.servers.filter(s => !alive(s.pid) && fs.existsSync(sdir(s)) && (s.autostart || (s.wanted && s.autorestart)));
  if (due.length) setTimeout(async () => { const ok = [], kept = [];
    for (const s of due) {
      if (alive(s.pid)) continue;   // hann tas över av sampleServers
      if (await adopt(s)) { s.wanted = true; save(); kept.push(s.name); continue; }   // kör redan (agenten startades om): ta över, starta inte en till
      try { startServer(s); ok.push(s.name); } catch (e) { event(`${s.name} kunde inte startas: ${e.message}`, 'bad', 'crash'); } }
    if (kept.length) event('Körde redan och togs över: ' + kept.join(', ') + '.', 'info', 'info');
    if (ok.length) { event('Startade automatiskt: ' + ok.join(', ') + '.', 'info', 'info'); botSay('🟢 Startade: ' + ok.map(n => '**' + n + '**').join(', ') + '.'); } }, 15000);
}
const beat = () => fs.writeFile(HEART, String(Date.now()), () => {});
// Startar agenten automatiskt med datorn? (Windows: schemalagd uppgift, Linux: systemd-tjänst)
let autostart = { on: null, at: 0 };
async function checkAutostart() {
  if (Date.now() - autostart.at < 300000 && autostart.on != null) return autostart.on;
  const on = WIN ? await new Promise(r => execFile('schtasks', ['/Query', '/TN', 'VICTOR Server'], { windowsHide: true }, e => r(!e)))
                 : (await run('systemctl', ['is-enabled', 'victor-server'])).trim() === 'enabled';
  autostart = { on, at: Date.now() }; return on;
}
let isAdmin = null;
async function adminRights() {
  if (isAdmin != null) return isAdmin;
  isAdmin = WIN ? await new Promise(r => execFile('net', ['session'], { windowsHide: true }, e => r(!e))) : process.getuid && process.getuid() === 0;
  return isAdmin;
}
async function setAutostart(on) {
  if (!(await adminRights())) throw new Error(WIN ? 'Programmet saknar administratörsbehörighet. Kör ' + (on ? 'installera-autostart.cmd' : 'ta-bort-autostart.cmd') + ' på serverdatorn en gång; därefter går det att ändra här.'
                                                  : 'Kräver root. Kör sudo sh autostart-linux.sh' + (on ? '' : ' --remove') + ' på serverdatorn.');
  if (WIN) await runP('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'autostart-windows.ps1'), '-Quiet', ...(on ? [] : ['-Remove'])], 120000);
  else await runP('sh', [path.join(ROOT, 'autostart-linux.sh'), ...(on ? [] : ['--remove'])], 120000);
  autostart.at = 0; event(on ? 'Autostart med datorn slogs på från panelen.' : 'Autostart med datorn stängdes av från panelen.', 'info', 'info');
}
function powerAction(action) {
  cfg.plannedPower = { action, at: Date.now() }; save();
  event(action === 'restart' ? 'Datorn startas om från panelen.' : 'Datorn stängs av från panelen.', 'info', 'online');
  for (const s of cfg.servers) if (alive(s.pid)) { const w = s.wanted; stopServer(s); s.wanted = w; }   // "wanted" behålls, så att de startar igen efteråt
  save();
  setTimeout(() => {
    const [cmd, args] = WIN ? ['shutdown', [action === 'restart' ? '/r' : '/s', '/t', '5', '/c', 'V.I.C.T.O.R. Server']]
                            : ['systemctl', [action === 'restart' ? 'reboot' : 'poweroff']];
    execFile(cmd, args, { windowsHide: true }, e => { if (e) { delete cfg.plannedPower; save(); event('Datorn kunde inte ' + (action === 'restart' ? 'startas om' : 'stängas av') + ': ' + e.message, 'bad', 'online'); } });
  }, 4000);
}
// ------------------------------------------------------------------ uppdatering av V.I.C.T.O.R. Server själv
// Senaste versionen läses från GitHub Pages (version.json). Är programmet en git-klon hämtas den med git pull, annars laddas paketet ner,
// kontrolleras mot sin SHA-256 och packas upp över programmet (mappen data rörs aldrig). Därefter startar programmet om sig självt.
const UPD_BASE = (process.env.VICTOR_UPDATE_URL || 'https://vbridgemountain.github.io/victor/server/').replace(/\/?$/, '/');
const GIT_DIR = [ROOT, path.dirname(ROOT)].find(d => fs.existsSync(path.join(d, '.git')));
const upd = { latest: null, notes: '', info: null, at: 0, busy: false, error: '', step: '' };
const newer = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };
async function checkUpdate(force) {
  if (!force && Date.now() - upd.at < 3 * 3600e3 && upd.latest) return upd;
  const r = await fetch(UPD_BASE + 'version.json?t=' + Date.now(), { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('Kunde inte läsa senaste versionen (' + r.status + ').');
  const j = await r.json(); Object.assign(upd, { latest: String(j.version || ''), notes: String(j.notes || ''), info: j, at: Date.now() });
  if (newer(upd.latest, VERSION) && cfg.updNotified !== upd.latest) { cfg.updNotified = upd.latest; save(); event(`Ny version av V.I.C.T.O.R. Server finns: ${upd.latest} (du har ${VERSION}).`, 'info', 'info'); }
  return upd;
}
function restartSelf() {
  const q = a => '"' + String(a).replace(/"/g, '') + '"', args = process.argv.slice(1);
  if (SERVICE && !WIN) return setTimeout(() => process.exit(0), 800);   // systemd startar om tjänsten
  if (WIN) {
    const cmd = SERVICE ? 'timeout /t 3 /nobreak >nul & schtasks /Run /TN "VICTOR Server"'   // den schemalagda uppgiften startas igen
                        : `timeout /t 2 /nobreak >nul & start "V.I.C.T.O.R. Server" /d ${q(ROOT)} ${q(process.execPath)} ${args.map(q).join(' ')}`;
    spawn('cmd.exe', ['/d /s /c "' + cmd + '"'], { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true }).unref();
  } else spawn('sh', ['-c', `sleep 2; cd ${q(ROOT)} && exec ${q(process.execPath)} ${args.map(q).join(' ')} >> ${q(path.join(LOGS, 'server.log'))} 2>&1`], { detached: true, stdio: 'ignore' }).unref();
  setTimeout(() => process.exit(0), 800);
}
async function applyUpdate() {
  if (upd.busy) throw new Error('Uppdateringen pågår redan.');
  upd.busy = true; upd.error = '';
  try {
    if (GIT_DIR) {
      upd.step = 'Hämtar med git …';
      await runP('git', ['-c', 'safe.directory=*', '-C', GIT_DIR, 'pull', '--ff-only'], 180000);
    } else {
      const info = (await checkUpdate(true)).info || {}, file = WIN ? info.zip : info.tgz, want = String((WIN ? info.zipSha256 : info.tgzSha256) || '').toLowerCase();
      if (!file || !want) throw new Error('Paketet saknas i version.json.');
      upd.step = 'Laddar ner ' + file + ' …';
      const r = await fetch(UPD_BASE + file + '?v=' + encodeURIComponent(upd.latest), { signal: AbortSignal.timeout(300000) });
      if (!r.ok) throw new Error('Nedladdningen misslyckades (' + r.status + ').');
      const buf = Buffer.from(await r.arrayBuffer());
      if (crypto.createHash('sha256').update(buf).digest('hex') !== want) throw new Error('Paketet stämmer inte med sin kontrollsumma. Inget har ändrats.');
      upd.step = 'Packar upp …';
      const dir = path.join(DATA, 'update'), out = path.join(dir, 'ny'), pkg = path.join(dir, path.basename(file));
      fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(out, { recursive: true }); fs.writeFileSync(pkg, buf);
      await runP(TAR, [WIN ? '-xf' : '-xzf', pkg, '-C', out], 120000);
      const src = path.join(out, 'victor-server');
      if (!fs.existsSync(path.join(src, 'server.js'))) throw new Error('Paketet ser inte ut som V.I.C.T.O.R. Server.');
      upd.step = 'Byter ut filerna …';
      fs.cpSync(src, ROOT, { recursive: true, force: true, filter: f => path.relative(src, f).split(path.sep)[0] !== 'data' });
      fs.rmSync(dir, { recursive: true, force: true });
    }
    cfg.updatedFrom = { version: VERSION, at: Date.now() }; save();
    upd.step = 'Startar om …'; event('V.I.C.T.O.R. Server uppdateras och startar om.', 'info', 'info');
    restartSelf();
  } catch (e) { upd.busy = false; upd.step = ''; upd.error = e.message; event('Uppdateringen misslyckades: ' + e.message, 'bad', 'info'); throw e; }
}

const macs = () => Object.entries(os.networkInterfaces()).flatMap(([name, l]) => l.filter(a => !a.internal && a.family === 'IPv4' && a.mac && a.mac !== '00:00:00:00:00:00').map(a => ({ name, ip: a.address, mac: a.mac })));

// SteamCMD hämtas från Valves egen adress när man trycker på knappen i panelen.
let scInstall = null;
async function installSteamcmd() {
  if (scInstall) throw new Error('Installationen pågår redan.');
  const dir = path.join(DATA, 'steamcmd'), file = path.join(dir, WIN ? 'steamcmd.zip' : 'steamcmd_linux.tar.gz');
  fs.mkdirSync(dir, { recursive: true }); scInstall = 'Hämtar SteamCMD …';
  try {
    await new Promise((ok, fail) => https.get('https://steamcdn-a.akamaihd.net/client/installer/' + path.basename(file), r => {
      if (r.statusCode !== 200) return fail(new Error('Hämtningen misslyckades (HTTP ' + r.statusCode + ').'));
      const w = fs.createWriteStream(file); r.pipe(w); w.on('finish', ok); w.on('error', fail);
    }).on('error', fail));
    scInstall = 'Packar upp …';
    if (WIN) await run('powershell', ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath $env:VF -DestinationPath $env:VD -Force'], { timeout: 120000, env: { ...process.env, VF: file, VD: dir } });
    else await run(TAR, ['-xzf', file, '-C', dir], { timeout: 120000 });
    fs.rmSync(file, { force: true });
    if (!steamcmdPath()) throw new Error('SteamCMD gick inte att packa upp.');
  } finally { scInstall = null; }
}

// ------------------------------------------------------------------ labbet: kodprojekt, terminal, anslutningar
const PROJ = path.join(DATA, 'projects');
function labPath(rel) {   // allt i labbet håller sig inom projektmappen
  const p = path.resolve(PROJ, String(rel || '').replace(/\0/g, ''));
  if (p !== PROJ && !p.startsWith(PROJ + path.sep)) throw new Error('Ogiltig sökväg.');
  return p;
}
function labTree() {
  fs.mkdirSync(PROJ, { recursive: true });
  let left = 1500;
  const walk = (dir, rel) => fs.readdirSync(dir, { withFileTypes: true })
    .filter(e => !e.name.startsWith('.') && e.name !== 'node_modules' && e.name !== '__pycache__')
    .sort((a, b) => b.isDirectory() - a.isDirectory() || a.name.localeCompare(b.name))
    .flatMap(e => { if (left-- <= 0) return [];
      const r = rel ? rel + '/' + e.name : e.name;
      return e.isDirectory() ? [{ path: r, dir: true }, ...walk(path.join(dir, e.name), r)] : e.isFile() ? [{ path: r }] : []; });
  return fs.readdirSync(PROJ, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.'))
    .map(e => ({ name: e.name, files: walk(path.join(PROJ, e.name), '') }));
}
// Kommandoterminal: ett skal med rörledningar (ingen riktig tty, så helskärmsprogram som vim fungerar inte).
const terms = new Map();
function termStart(project) {
  const cwd = labPath(project); if (!fs.existsSync(cwd)) throw new Error('Projektet finns inte.');
  if (terms.size >= 4) termKill(terms.keys().next().value);
  const id = crypto.randomBytes(6).toString('hex');
  const env = { ...process.env, TERM: 'dumb', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' };   // rätt åäö och utskrift direkt från Python
  const p = WIN ? spawn('cmd.exe', ['/Q', '/K', 'chcp 65001>nul'], { cwd, windowsHide: true, env })
                : spawn('bash', ['--noprofile', '--norc'], { cwd, detached: true, env });
  const t = { p, buf: '', subs: new Set(), alive: true };
  const out = d => { const s = d.toString('utf8').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''); t.buf = (t.buf + s).slice(-60000);
    for (const r of t.subs) r.write(`data: ${JSON.stringify(s)}\n\n`); };
  p.stdout.on('data', out); p.stderr.on('data', out); p.on('error', e => out('\n[' + e.message + ']\n'));
  p.on('exit', () => { t.alive = false; out('\n[terminalen avslutades]\n'); for (const r of t.subs) r.end(); terms.delete(id); });
  terms.set(id, t); return id;
}
function termKill(id) {
  const t = terms.get(id); if (!t) return;
  if (WIN) execFile('taskkill', ['/PID', String(t.p.pid), '/T', '/F'], { windowsHide: true }, () => {});
  else try { process.kill(-t.p.pid, 'SIGKILL'); } catch { }
}
process.on('exit', () => { for (const id of terms.keys()) termKill(id); });
let toolsCache = null;
async function labTools() {   // vilka språk och verktyg som finns installerade på den här maskinen
  if (toolsCache && Date.now() - toolsCache.at < 60000) return toolsCache.v;
  const ver = async (cmd, args = ['--version']) => { const o = await run(cmd, args, { timeout: 6000, shell: WIN }); const m = o.match(/\d+\.\d+(\.\d+)?/); return o.trim() ? (m ? m[0] : 'finns') : null; };
  const [py3, py, node, gpp, gcc, git, ard] = await Promise.all([ver('python3'), ver('python'), ver('node'), ver('g++'), ver('gcc'), ver('git'), ver('arduino-cli', ['version'])]);
  const v = { python: py3 ? { cmd: 'python3', v: py3 } : py ? { cmd: 'python', v: py } : null, node: node && { cmd: 'node', v: node },
    'g++': gpp && { cmd: 'g++', v: gpp }, gcc: gcc && { cmd: 'gcc', v: gcc }, git: git && { cmd: 'git', v: git }, 'arduino-cli': ard && { cmd: 'arduino-cli', v: ard } };
  toolsCache = { at: Date.now(), v }; return v;
}
async function serialPorts() {   // inkopplade kort (Arduino, ESP32 …) syns som serieportar
  if (WIN) return (await run('powershell', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_PnPEntity | Where-Object { $_.Name -match '\\(COM\\d+\\)' } | ForEach-Object { $_.Name }"])).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const out = [];
  try { for (const n of fs.readdirSync('/dev/serial/by-id')) out.push(n + ' → ' + path.basename(fs.realpathSync('/dev/serial/by-id/' + n))); } catch { }
  if (!out.length) try { for (const n of fs.readdirSync('/dev')) if (/^tty(USB|ACM)\d+$/.test(n)) out.push('/dev/' + n); } catch { }
  return out;
}
const tcpCheck = (host, port) => new Promise(res => {   // går det att ansluta till en enhet eller tjänst?
  const t0 = Date.now(), s = require('net').connect({ host, port, timeout: 3000 });
  const end = (ok, why) => { s.destroy(); res({ ok, why, ms: Date.now() - t0 }); };
  s.on('connect', () => end(true, 'öppen')); s.on('timeout', () => end(false, 'inget svar'));
  s.on('error', e => end(false, e.code === 'ECONNREFUSED' ? 'stängd (nekad)' : e.code === 'ENOTFOUND' ? 'okänd adress' : e.code || 'fel'));
});
async function labApi(req, res, url, m) {
  const p = url.pathname, q = url.searchParams;
  if (p === '/api/lab/tree' && m === 'GET') return send(res, 200, { projects: labTree(), root: PROJ });
  if (p === '/api/lab/tools' && m === 'GET') return send(res, 200, { tools: await labTools(), serial: await serialPorts(), platform: WIN ? 'win' : 'linux' });
  if (p === '/api/lab/file' && m === 'GET') {
    const f = labPath(q.get('path')), st = fs.statSync(f);
    if (st.size > 1 << 20) return send(res, 400, { error: 'Filen är för stor för redigeraren (över 1 MB).' });
    const b = fs.readFileSync(f); if (b.includes(0)) return send(res, 400, { error: 'Filen är inte en textfil.' });
    return send(res, 200, { text: b.toString('utf8') });
  }
  if (p === '/api/lab/term/stream' && m === 'GET') {
    const t = terms.get(q.get('id')); if (!t) return send(res, 404, { error: 'Terminalen finns inte.' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    res.write(`data: ${JSON.stringify(t.buf)}\n\n`); t.subs.add(res); req.on('close', () => t.subs.delete(res)); return;
  }
  if (m !== 'POST') return send(res, 404, { error: 'Finns inte.' });
  const b = await body(req, 2 << 20);
  if (p === '/api/lab/file') { const f = labPath(b.path); if (f === PROJ) throw new Error('Ogiltig sökväg.');
    fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, String(b.text == null ? '' : b.text)); return send(res, 200, { ok: true }); }
  if (p === '/api/lab/project') { const n = clean(b.name, 40); if (!/^[\p{L}\p{N} _-]+$/u.test(n)) throw new Error('Namnet får bara innehålla bokstäver, siffror, mellanslag, - och _.');
    const d = labPath(n); if (fs.existsSync(d)) throw new Error('Det finns redan ett projekt med det namnet.'); fs.mkdirSync(d, { recursive: true }); return send(res, 200, { ok: true }); }
  if (p === '/api/lab/delete') { const f = labPath(b.path); if (f === PROJ) throw new Error('Ogiltig sökväg.'); fs.rmSync(f, { recursive: true, force: true }); return send(res, 200, { ok: true }); }
  if (p === '/api/lab/term') return send(res, 200, { id: termStart(b.project) });
  if (p === '/api/lab/term/input') { const t = terms.get(b.id); if (!t || !t.alive) return send(res, 404, { error: 'Terminalen är avslutad.' }); t.p.stdin.write(String(b.text).slice(0, 4000) + '\n'); return send(res, 200, { ok: true }); }
  if (p === '/api/lab/term/kill') { termKill(b.id); return send(res, 200, { ok: true }); }
  if (p === '/api/lab/check') { const host = clean(b.host, 120), port = portNum(b.port);
    if (!/^[a-z0-9.:-]+$/i.test(host) || !port) throw new Error('Ange adress och port.'); return send(res, 200, await tcpCheck(host, port)); }
  send(res, 404, { error: 'Finns inte.' });
}

// ------------------------------------------------------------------ inloggning
// Inloggningar sparas (bara ett fingeravtryck av kakan), så att man är kvar inloggad när servern startats om, t.ex. efter en uppdatering
const SESS_FILE = path.join(DATA, 'sessions.json'), tokHash = t => crypto.createHash('sha256').update(String(t)).digest('hex');
const sessions = new Map();   // fingeravtryck → utgångstid
try { for (const [k, e] of Object.entries(JSON.parse(fs.readFileSync(SESS_FILE, 'utf8')))) if (e > Date.now()) sessions.set(k, e); } catch { }
const saveSessions = () => fs.writeFile(SESS_FILE, JSON.stringify(Object.fromEntries(sessions)), () => {});
const cookieTok = req => (/(?:^|;\s*)victor=([a-f0-9]{48})/.exec(req.headers.cookie || '') || [])[1];
const authed = req => { const t = cookieTok(req), k = t && tokHash(t), e = k && sessions.get(k); if (!e) return false; if (e < Date.now()) { sessions.delete(k); saveSessions(); return false; } return true; };
// Bakom en tunnel eller omvänd proxy (Cloudflare Tunnel, Tailscale Funnel, nginx) kommer alla anrop från den egna maskinen.
// Då står besökarens riktiga adress i ett huvud, och anropet räknas inte som lokalt.
const loopback = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
const fwd = req => req.headers['cf-connecting-ip'] || (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
const isLocal = req => loopback(req) && !fwd(req);
const clientIp = req => clean((loopback(req) && fwd(req)) || req.socket.remoteAddress || '?', 60);
const isHttps = req => !!req.socket.encrypted || (loopback(req) && req.headers['x-forwarded-proto'] === 'https');
function newSession(req, res) {
  const t = crypto.randomBytes(24).toString('hex'); sessions.set(tokHash(t), Date.now() + 30 * 864e5);
  for (const [k, e] of sessions) if (e < Date.now()) sessions.delete(k); saveSessions();
  res.setHeader('Set-Cookie', `victor=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${30 * 86400}${isHttps(req) ? '; Secure' : ''}`);
}
// Spärr per besökare: fem fel ger en minuts väntan, och väntan fördubblas för varje ny omgång (högst en timme).
const tries = new Map();
function locked(ip) { const t = tries.get(ip); return t && t.until > Date.now() ? Math.ceil((t.until - Date.now()) / 1000) : 0; }
function failed(ip) { const t = tries.get(ip) || { n: 0, rounds: 0, until: 0 };
  if (++t.n >= 5) { t.n = 0; t.until = Date.now() + Math.min(3600, 60 * 2 ** t.rounds++) * 1000; }
  tries.set(ip, t); if (tries.size > 5000) tries.delete(tries.keys().next().value); }
const ACCESS = path.join(LOGS, 'access.log');
const logAccess = (req, what) => fs.appendFile(ACCESS, `${new Date().toISOString()}\t${clientIp(req)}\t${what}\n`, () => {});
// Tvåstegsinloggning (TOTP, samma som Google Authenticator, Microsoft Authenticator, Aegis m.fl.)
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const b32enc = buf => { let bits = '', out = ''; for (const x of buf) bits += x.toString(2).padStart(8, '0'); for (let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)]; return out; };
const b32dec = s => { let bits = ''; for (const c of s) bits += B32.indexOf(c).toString(2).padStart(5, '0'); return Buffer.from((bits.match(/.{8}/g) || []).map(b => parseInt(b, 2))); };
function totpAt(secret, step) { const c = Buffer.alloc(8); c.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', b32dec(secret)).update(c).digest(), o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0'); }
function totpOk(secret, code) { code = String(code || '').replace(/\D/g, ''); if (code.length !== 6) return false;
  const now = Math.floor(Date.now() / 30000); return [-1, 0, 1].some(d => crypto.timingSafeEqual(Buffer.from(totpAt(secret, now + d)), Buffer.from(code))); }
// QR-kod (byteläge, felrättning M, version 1–10) som SVG, utan externa paket: för att skanna in tvåstegsnyckeln med mobilen
function qrMatrix(text, forceMask) {
  const data = Buffer.from(text, 'utf8'), ECC = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26], NB = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
  const raw = v => { let r = (16 * v + 128) * v + 64; if (v >= 2) { const n = Math.floor(v / 7) + 2; r -= (25 * n - 10) * n - 55; if (v >= 7) r -= 36; } return r; };
  let ver = 1; for (; ver <= 10; ver++) if (4 + (ver < 10 ? 8 : 16) + data.length * 8 <= (Math.floor(raw(ver) / 8) - ECC[ver] * NB[ver]) * 8) break;
  if (ver > 10) throw new Error('För lång text för QR-koden.');
  const cap = Math.floor(raw(ver) / 8) - ECC[ver] * NB[ver], bits = [];
  const put = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push((v >>> i) & 1); };
  put(4, 4); put(data.length, ver < 10 ? 8 : 16); for (const b of data) put(b, 8);
  put(0, Math.min(4, cap * 8 - bits.length)); put(0, (8 - bits.length % 8) % 8);
  for (let p = 0xEC; bits.length < cap * 8; p ^= 0xEC ^ 0x11) put(p, 8);
  const cw = []; for (let i = 0; i < bits.length; i += 8) cw.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  const mul = (x, y) => { let z = 0; for (let i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11D); z ^= ((y >>> i) & 1) * x; } return z; };
  const el = ECC[ver], div = new Array(el).fill(0); div[el - 1] = 1;
  for (let i = 0, root = 1; i < el; i++, root = mul(root, 2)) for (let j = 0; j < el; j++) { div[j] = mul(div[j], root); if (j + 1 < el) div[j] ^= div[j + 1]; }
  const rem = d => { const r = new Array(el).fill(0); for (const b of d) { const f = b ^ r.shift(); r.push(0); div.forEach((c, i) => r[i] ^= mul(c, f)); } return r; };
  const nb = NB[ver], rawCw = Math.floor(raw(ver) / 8), nShort = nb - rawCw % nb, shortLen = Math.floor(rawCw / nb), blocks = [];
  for (let i = 0, k = 0; i < nb; i++) { const d = cw.slice(k, k + shortLen - el + (i < nShort ? 0 : 1)); k += d.length; const e = rem(d); if (i < nShort) d.push(0); blocks.push(d.concat(e)); }
  const all = []; for (let i = 0; i < blocks[0].length; i++) blocks.forEach((b, j) => { if (i !== shortLen - el || j >= nShort) all.push(b[i]); });
  const size = ver * 4 + 17, M = [...Array(size)].map(() => new Array(size).fill(false)), F = [...Array(size)].map(() => new Array(size).fill(false));
  const set = (x, y, d) => { M[y][x] = d; F[y][x] = true; };
  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
    const x = cx + dx, y = cy + dy, d = Math.max(Math.abs(dx), Math.abs(dy)); if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, d !== 2 && d !== 4); }
  if (ver > 1) { const n = Math.floor(ver / 7) + 2, step = Math.ceil((ver * 4 + 4) / (n * 2 - 2)) * 2, pos = [6];
    for (let p = size - 7; pos.length < n; p -= step) pos.splice(1, 0, p);
    pos.forEach((a, i) => pos.forEach((b, j) => { if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) return;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(a + dx, b + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1); })); }
  const format = mask => { let r = mask; for (let i = 0; i < 10; i++) r = (r << 1) ^ ((r >>> 9) * 0x537); const b = ((mask << 10) | r) ^ 0x5412, bit = i => ((b >>> i) & 1) === 1;
    for (let i = 0; i < 6; i++) set(8, i, bit(i)); set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8)); for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i)); for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i)); set(8, size - 8, true); };
  format(0);
  if (ver >= 7) { let r = ver; for (let i = 0; i < 12; i++) r = (r << 1) ^ ((r >>> 11) * 0x1F25); const b = (ver << 12) | r;
    for (let i = 0; i < 18; i++) { const d = ((b >>> i) & 1) === 1, a = size - 11 + i % 3, c = Math.floor(i / 3); set(a, c, d); set(c, a, d); } }
  for (let right = size - 1, i = 0; right >= 1; right -= 2) { if (right === 6) right = 5;
    for (let v = 0; v < size; v++) for (let j = 0; j < 2; j++) { const x = right - j, y = ((right + 1) & 2) === 0 ? size - 1 - v : v;
      if (!F[y][x] && i < all.length * 8) { M[y][x] = ((all[i >>> 3] >>> (7 - (i & 7))) & 1) === 1; i++; } } }
  const inv = [(x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, x => x % 3 === 0, (x, y) => (x + y) % 3 === 0, (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
    (x, y) => x * y % 2 + x * y % 3 === 0, (x, y) => (x * y % 2 + x * y % 3) % 2 === 0, (x, y) => ((x + y) % 2 + x * y % 3) % 2 === 0];
  const apply = m => { for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!F[y][x] && inv[m](x, y)) M[y][x] = !M[y][x]; };
  const penalty = () => { let p = 0, dark = 0;   // förenklad: långa rader, 2×2-block och balans mellan mörkt och ljust
    for (let a = 0; a < size; a++) for (const hor of [true, false]) { let run = 0, last = null;
      for (let b = 0; b < size; b++) { const c = hor ? M[a][b] : M[b][a]; if (c === last) { if (++run === 5) p += 3; else if (run > 5) p++; } else { last = c; run = 1; } } }
    for (let y = 0; y < size - 1; y++) for (let x = 0; x < size - 1; x++) { const c = M[y][x]; if (c === M[y][x + 1] && c === M[y + 1][x] && c === M[y + 1][x + 1]) p += 3; }
    for (const r of M) for (const c of r) dark += c; return p + Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10; };
  let best = forceMask, low = Infinity;
  if (best == null) for (let m = 0; m < 8; m++) { apply(m); format(m); const p = penalty(); if (p < low) { low = p; best = m; } apply(m); }
  apply(best); format(best); return M;
}
function qrSvg(text) { const M = qrMatrix(text), n = M.length, q = 4; let d = '';
  M.forEach((r, y) => r.forEach((c, x) => { if (c) d += `M${x + q} ${y + q}h1v1h-1z`; }));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n + q * 2} ${n + q * 2}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#000"/></svg>`; }

// Stämmer koden om man tillåter en felställd klocka? Ger hur många 30-sekundersteg serverns klocka går fel (inom ±30 minuter), annars null.
function totpSkew(secret, code) { code = String(code || '').replace(/\D/g, ''); if (code.length !== 6) return null;
  const now = Math.floor(Date.now() / 30000); for (let i = 2; i <= 60; i++) for (const d of [i, -i]) if (totpAt(secret, now + d) === code) return d; return null; }
const skewMsg = d => `Koden stämmer, men klockan i serverdatorn går ungefär ${Math.round(Math.abs(d) / 2)} minuter ${d > 0 ? 'efter' : 'före'}. `
  + 'Rätta klockan på serverdatorn (Inställningar → Tid och språk → Datum och tid → Synkronisera nu) och försök igen.';

// ------------------------------------------------------------------ spelhallen: egna spelfiler som spelas i webbläsaren
// Emulatorn (EmulatorJS) körs i en egen webbadress (porten efter panelens), skild från panelen, så att emulatorns kod
// aldrig kan nå panelens inloggning. Spelfilerna hämtas dit med en tidsbegränsad nyckel i adressen.
const ROMS = path.join(DATA, 'roms'), APORT = +(process.env.VICTOR_ARCADE_PORT || PORT + 1);
const SYSTEMS = [
  { key: 'psx', name: 'PlayStation', exts: ['chd', 'pbp', 'iso', 'bin', 'cue', 'img'] },
  { key: 'n64', name: 'Nintendo 64', exts: ['z64', 'n64', 'v64'] },
  { key: 'snes', name: 'Super Nintendo', exts: ['sfc', 'smc'] },
  { key: 'nes', name: 'Nintendo (NES)', exts: ['nes'] },
  { key: 'gba', name: 'Game Boy Advance', exts: ['gba'] },
  { key: 'gb', name: 'Game Boy / Color', exts: ['gb', 'gbc'] },
  { key: 'nds', name: 'Nintendo DS', exts: ['nds'] },
  { key: 'segaMD', name: 'Sega Mega Drive', exts: ['md', 'gen', 'smd', 'bin'] },
  { key: 'segaMS', name: 'Sega Master System', exts: ['sms'] },
  { key: 'segaGG', name: 'Sega Game Gear', exts: ['gg'] },
  { key: 'atari2600', name: 'Atari 2600', exts: ['a26'] },
];
if (!cfg.secret) { cfg.secret = crypto.randomBytes(32).toString('hex'); save(); }
const sign = s => crypto.createHmac('sha256', cfg.secret).update(s).digest('base64url');
const romToken = rel => { const b = Buffer.from(JSON.stringify({ p: rel, e: Date.now() + 12 * 3600e3 })).toString('base64url'); return b + '.' + sign(b); };
function romFromToken(tok) { const [b, sig] = String(tok).split('.'); if (!b || !sig || sig.length !== sign(b).length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(sign(b)))) return null;
  try { const j = JSON.parse(Buffer.from(b, 'base64url')); return j.e > Date.now() ? j.p : null; } catch { return null; } }
const romName = n => { const s = path.basename(String(n || '')).replace(/[^\p{L}\p{N} ._()\[\]!&',+-]/gu, '_').trim().slice(0, 120); return /^[^.]/.test(s) ? s : ''; };
function romPath(system, name) { const sys = SYSTEMS.find(s => s.key === system), n = romName(name);
  if (!sys || !n) throw new Error('Okänt system eller filnamn.');
  const ext = n.split('.').pop().toLowerCase(); if (![...sys.exts, 'zip', '7z'].includes(ext)) throw new Error(`Filtypen .${ext} hör inte till ${sys.name}.`);
  return path.join(ROMS, sys.key, n); }
function arcadeList() {
  const games = [];
  for (const s of SYSTEMS) { let files = []; try { files = fs.readdirSync(path.join(ROMS, s.key)); } catch { }
    for (const f of files.sort((a, b) => a.localeCompare(b))) { const ext = f.split('.').pop().toLowerCase(); if (ext === 'cue' || ![...s.exts, 'zip', '7z'].includes(ext)) continue;
      games.push({ system: s.key, name: f, size: fs.statSync(path.join(ROMS, s.key, f)).size, token: romToken(s.key + '/' + f) }); } }
  let bios = []; try { bios = fs.readdirSync(path.join(ROMS, 'bios')).filter(f => /\.bin$/i.test(f)).map(f => ({ system: f.replace(/\.bin$/i, ''), token: romToken('bios/' + f) })); } catch { }
  return { systems: SYSTEMS, games, bios, port: APORT, url: cfg.arcadeUrl || '', root: ROMS };
}
function arcadeUpload(req, res, url) {   // tar emot filen som en ström rakt till disk
  const f = romPath(url.searchParams.get('system'), url.searchParams.get('name')), tmp = f + '.del';
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const w = fs.createWriteStream(tmp); let n = 0, dead = false;
  const fail = msg => { if (dead) return; dead = true; w.destroy(); fs.rm(tmp, { force: true }, () => {}); if (!res.headersSent) send(res, 400, { error: msg }); req.destroy(); };
  req.on('data', c => { n += c.length; if (n > 4 * 2 ** 30) fail('Filen är större än 4 GB.'); });
  req.on('aborted', () => fail('Uppladdningen avbröts.')); w.on('error', e => fail(e.message));
  req.pipe(w); w.on('finish', () => { if (dead) return; fs.renameSync(tmp, f); send(res, 200, { ok: true }); });
}
function arcadeServer(req, res) {   // spelarens egen adress: bara spelarsidan och spelfiler med giltig nyckel
  let url; try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(400); return res.end(); }
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer');
  if (url.pathname === '/player.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache',
      'Content-Security-Policy': "default-src 'self' https://cdn.emulatorjs.org blob: data: 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; worker-src 'self' blob:" });
    return fs.createReadStream(path.join(ROOT, 'arcade', 'player.html')).pipe(res);
  }
  const m = url.pathname.match(/^\/rom\/([\w.-]+)\//), rel = m && romFromToken(m[1]), file = rel && path.join(ROMS, rel);
  if (!file || !file.startsWith(ROMS + path.sep) || !fs.existsSync(file)) { res.writeHead(404); return res.end('Finns inte'); }
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(file).size, 'Cache-Control': 'private, max-age=3600' });
  fs.createReadStream(file).pipe(res);
}

// ------------------------------------------------------------------ http
const MIME = { '.webmanifest': 'application/manifest+json', '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
const body = (req, max = 65536) => new Promise((ok, fail) => { let d = ''; req.on('data', c => { d += c; if (d.length > max) { fail(new Error('För stor förfrågan.')); req.destroy(); } });
  req.on('end', () => { try { ok(d ? JSON.parse(d) : {}); } catch { fail(new Error('Ogiltig JSON.')); } }); });
const clean = (v, max = 200) => String(v == null ? '' : v).replace(/[\r\n\0]/g, ' ').trim().slice(0, max);
const portNum = v => { const n = +v | 0; return n > 0 && n < 65536 ? n : 0; };

async function status() {
  const [d] = await Promise.all([disk(), samplePorts()]); publicIp();
  return {
    host: os.hostname(), os: `${os.type()} ${os.release()}`, platform: WIN ? 'win' : 'linux', uptime: os.uptime(),
    cpu: Math.round(cpuPct), cores: os.cpus().length, mem: { total: os.totalmem(), free: os.freemem() }, disk: d,
    net: { rx: net.rx, tx: net.tx, rxRate: net.rxRate, txRate: net.txRate, hist: net.hist, since: net.since, local: localIps(), publicIp: pubIp.ip },
    ports: ports.list, servers: cfg.servers.map(serverView), templates: TEMPLATES,
    steamcmd: { path: steamcmdPath(), installing: scInstall, error: scErr }, serversDir: cfg.serversDir, arcadePort: APORT,
    version: VERSION, update: { latest: upd.latest, available: !!upd.latest && newer(upd.latest, VERSION), busy: upd.busy, step: upd.step, error: upd.error },
    power: { ...power, autostart: await checkAutostart(), service: SERVICE, macs: macs() }, events: recentEvents(12), totpOn: !!cfg.totp,
    notify: (n => ({ ntfy: n.ntfy || '', ntfyOn: n.ntfyOn !== false, discord: !!n.discord, discordName: n.discordName || '', discordOn: n.discordOn !== false,
      events: Object.fromEntries(Object.keys(KINDS).map(k => [k, wants(k)])), error: notifyErr }))(cfg.notify || {}),
    bot: { on: !!(cfg.bot && cfg.bot.on), hasToken: !!(cfg.bot && cfg.bot.token), channel: (cfg.bot && cfg.bot.channel) || '', user: bot.user, ready: bot.ready, error: bot.error,
      invite: cfg.bot && cfg.bot.appId ? `https://discord.com/oauth2/authorize?client_id=${cfg.bot.appId}&scope=bot%20applications.commands&permissions=19456` : '' },
    maintenance: !!cfg.maintenance, admin: await adminRights(),
  };
}
// Översikt för V.I.C.T.O.R.-widgeten på dator och telefon: bara läsning, med en egen läsnyckel i stället för inloggning.
// Det som behöver åtgärdas samlas i "alerts" (level: 'bad' = åtgärd behövs, 'warn' = håll koll).
// ------------------------------------------------------------------ synk för V.I.C.T.O.R. (glober, widgets, idéer, rekord)
// Egna konton, skilda från panelens inloggning: ett synk-konto kommer bara åt sin egen data, aldrig panelen.
// Varje konto har två profiler, "dator" och "telefon", eftersom de har olika appar. Data skickas med en nyckel i stället för kaka.
const SYNC = path.join(DATA, 'sync'), SYNC_MAX = 5 << 20;
const syncUsers = () => (cfg.syncUsers = cfg.syncUsers || {});
const syncName = n => String(n || '').trim().toLowerCase();
const validName = n => /^[a-z0-9._-]{2,32}$/.test(n);
const sha = t => crypto.createHash('sha256').update(String(t)).digest('hex');
const syncFile = (u, prof) => path.join(SYNC, u, prof + '.json');
const newPassword = () => crypto.randomBytes(9).toString('base64url');
function syncUser(req) {   // vem nyckeln tillhör
  const t = (req.headers.authorization || '').replace(/^Bearer\s+/i, ''); if (t.length < 20) return null;
  const h = sha(t); for (const [n, u] of Object.entries(syncUsers())) if ((u.tokens || []).some(x => x.h === h)) return { name: n, u, h };
  return null;
}
function readSync(u, prof) { try { return JSON.parse(fs.readFileSync(syncFile(u, prof), 'utf8')); } catch { return { rev: 0, at: 0, data: null }; } }
async function syncApi(req, res, url, m) {
  res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, POST, OPTIONS'); res.setHeader('Access-Control-Max-Age', '600');
  if (m === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const p = url.pathname, ip = clientIp(req);
  if (p === '/api/sync/login' && m === 'POST') {
    if (locked(ip)) return send(res, 429, { error: 'För många försök. Vänta en stund.' });
    const b = await body(req), n = syncName(b.user), u = syncUsers()[n];
    const ok = u && crypto.timingSafeEqual(crypto.scryptSync(String(b.password || ''), u.pass.salt, 32), Buffer.from(u.pass.hash, 'hex'));
    if (!ok) { failed(ip); return send(res, 401, { error: 'Fel användarnamn eller lösenord.' }); }
    const t = crypto.randomBytes(32).toString('base64url');
    u.tokens = [...(u.tokens || []), { h: sha(t), at: Date.now(), dev: clean(b.device, 60) }].slice(-10); save();
    logAccess(req, 'synk-inloggning ' + n); return send(res, 200, { token: t, user: n });
  }
  const who = syncUser(req); if (!who) { if (req.headers.authorization) failed(ip); return send(res, 401, { error: 'Logga in igen.' }); }
  if (p === '/api/sync/logout' && m === 'POST') { who.u.tokens = who.u.tokens.filter(x => x.h !== who.h); save(); return send(res, 200, { ok: true }); }
  const prof = url.searchParams.get('profile'); if (!/^(dator|telefon)$/.test(prof || '')) return send(res, 400, { error: 'Okänd profil.' });
  if (p === '/api/sync/data' && m === 'GET') return send(res, 200, readSync(who.name, prof));
  if (p === '/api/sync/data' && m === 'PUT') {
    const b = await body(req, SYNC_MAX), cur = readSync(who.name, prof);
    if (!b.data || typeof b.data !== 'object' || !Array.isArray(b.data.globes)) return send(res, 400, { error: 'Ogiltig data.' });
    if (!b.force && (+b.base | 0) !== cur.rev) return send(res, 409, cur);   // någon annan enhet har sparat sedan dess
    const next = { rev: cur.rev + 1, at: Date.now(), dev: clean(b.device, 60), data: b.data };
    fs.mkdirSync(path.dirname(syncFile(who.name, prof)), { recursive: true });
    fs.writeFileSync(syncFile(who.name, prof) + '.tmp', JSON.stringify(next)); fs.renameSync(syncFile(who.name, prof) + '.tmp', syncFile(who.name, prof));
    who.u.last = Date.now(); save();
    return send(res, 200, { rev: next.rev, at: next.at });
  }
  send(res, 404, { error: 'Finns inte.' });
}
async function summary(req) {
  const d = await disk(), mem = 1 - os.freemem() / os.totalmem(), alerts = sysAlerts(d).map(({ level, text }) => ({ level, text })), add = (level, text) => alerts.push({ level, text });
  if (Date.now() - agentStart < 3600000 && power.downFrom && power.reason !== 'programmet var stoppat') add('warn', `Servern startades nyss igen efter ${power.reason}.`);
  const servers = cfg.servers.map(s => { const v = serverView(s);
    if (s.wanted && !v.running) add('bad', `${v.name} har stannat oväntat.`);
    else if (v.running && v.queryPort && !v.online && Date.now() - v.startedAt > 180000) add('warn', `${v.name} är igång men svarar inte på statusförfrågan.`);
    if (v.updateAvailable) add('warn', `${v.name} har en uppdatering att installera.`);
    if (v.jobText && v.jobText !== 'Klar' && !v.job) add('warn', `${v.name}: ${v.jobText}`);
    return { name: v.name, running: v.running, online: v.online, busy: !!v.job || v.stopping, players: v.query ? v.query.players : null, max: v.query ? v.query.max : null, port: v.port, update: v.updateAvailable,
      query: !!(v.queryPort || v.online || (v.status && !v.statusError)) }; });   // statusError: t.ex. saknat lösenord, då är "igång" bästa beskedet   // query: false = spelet har ingen statusfråga, så "igång" är det bästa besked som finns
  if (!cfg.totp && loopback(req) && fwd(req)) add('warn', 'Servern nås via nätet utan tvåstegsinloggning.');
  publicIp();
  return { host: os.hostname(), platform: WIN ? 'Windows' : 'Linux', uptime: os.uptime(), time: Date.now(), cpu: Math.round(cpuPct), mem: Math.round(mem * 100),
    disk: d ? { free: d.free, total: d.total } : null, net: { rxRate: Math.round(net.rxRate), txRate: Math.round(net.txRate), publicIp: pubIp.ip, local: localIps().map(a => a.ip) },
    ports: ports.list.filter(x => !x.local).length, servers, alerts };
}
async function api(req, res, url) {
  const p = url.pathname, m = req.method;
  if (p.startsWith('/api/sync/')) return syncApi(req, res, url, m);   // V.I.C.T.O.R.-appen på andra adresser, egen nyckel
  if (p === '/api/summary') {   // nås från en annan webbadress (skrivbordsappen), därför egna CORS-huvuden och nyckel i stället för kaka
    res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Headers', 'Authorization'); res.setHeader('Access-Control-Max-Age', '600');
    if (m === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (m !== 'GET') return send(res, 405, { error: 'Fel metod.' });
    const ip = clientIp(req), key = Buffer.from((req.headers.authorization || '').replace(/^Bearer\s+/i, '')), want = Buffer.from(cfg.readKey || '');
    if (locked(ip)) return send(res, 429, { error: 'För många försök. Vänta en stund.' });
    if (!cfg.readKey) return send(res, 403, { error: 'Ingen läsnyckel är skapad på servern.' });
    if (key.length !== want.length || !crypto.timingSafeEqual(key, want)) { failed(ip); return send(res, 401, { error: 'Fel läsnyckel.' }); }
    return send(res, 200, await summary(req));
  }
  if (m !== 'GET') {   // skydd mot att en annan webbsida skickar kommandon via din inloggade webbläsare
    const o = req.headers.origin; if (o && new URL(o).host !== req.headers.host) return send(res, 403, { error: 'Fel ursprung.' });
    if (p === '/api/arcade/upload') { if (!o) return send(res, 403, { error: 'Fel ursprung.' }); }   // filuppladdning: rå data, men bara från panelens egen sida
    else if (!/^application\/json/.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'JSON krävs.' });
  }
  if (p === '/api/session' && m === 'GET') return send(res, 200, { setup: !cfg.pass, authed: authed(req), local: isLocal(req), totp: !!cfg.totp });
  if (p === '/api/setup' && m === 'POST') {
    if (cfg.pass) return send(res, 400, { error: 'Ett lösenord finns redan.' });
    if (!isLocal(req)) return send(res, 403, { error: 'Första lösenordet måste väljas på servern själv (http://localhost:' + PORT + '), eller med: node server.js --set-password <lösenord>' });
    const b = await body(req); if (clean(b.password).length < 8) return send(res, 400, { error: 'Minst 8 tecken.' });
    cfg.pass = hashPw(String(b.password)); save(); newSession(req, res); return send(res, 200, { ok: true });
  }
  if (p === '/api/login' && m === 'POST') {
    const ip = clientIp(req), wait = locked(ip);
    if (wait) return send(res, 429, { error: `För många försök. Vänta ${wait > 90 ? Math.ceil(wait / 60) + ' minuter' : wait + ' sekunder'}.` });
    const b = await body(req);
    const pwOk = checkPw(b.password || '');
    if (!pwOk || (cfg.totp && !totpOk(cfg.totp, b.code))) { failed(ip); logAccess(req, 'misslyckad inloggning');
      const d = pwOk && cfg.totp ? totpSkew(cfg.totp, b.code) : null;
      return send(res, 401, { error: d !== null ? skewMsg(d) : cfg.totp ? 'Fel lösenord eller kod.' : 'Fel lösenord.' }); }
    tries.delete(ip); logAccess(req, 'inloggad'); newSession(req, res); return send(res, 200, { ok: true });
  }
  if (!authed(req)) return send(res, 401, { error: 'Inte inloggad.' });
  if (p === '/api/security' && m === 'GET') return send(res, 200, { totp: !!cfg.totp, https: isHttps(req), viaProxy: loopback(req) && !!fwd(req), you: clientIp(req),
    recent: tail(ACCESS, 12).split('\n').filter(Boolean).reverse(), arcadeUrl: cfg.arcadeUrl || '', readKey: cfg.readKey || '' });
  if (p === '/api/readkey' && m === 'POST') { const b = await body(req);
    if (b.action === 'off') delete cfg.readKey; else cfg.readKey = crypto.randomBytes(24).toString('base64url');
    save(); logAccess(req, b.action === 'off' ? 'läsnyckel borttagen' : 'ny läsnyckel'); return send(res, 200, { readKey: cfg.readKey || '' }); }
  // Nyckeln sparas tills den bekräftats, så att den inte byts ut om man trycker igen eller servern startas om under tiden
  if (p === '/api/2fa/start' && m === 'POST') { const b = await body(req);
    if (!cfg.totpPending || b.fresh) { cfg.totpPending = b32enc(crypto.randomBytes(20)); save(); } const totpPending = cfg.totpPending;
    const uri = `otpauth://totp/V.I.C.T.O.R.%20Server:${encodeURIComponent(os.hostname())}?secret=${totpPending}&issuer=V.I.C.T.O.R.%20Server`;
    return send(res, 200, { serverTime: Date.now(), secret: totpPending, uri, qr: qrSvg(uri) }); }
  if (p === '/api/2fa/enable' && m === 'POST') { const b = await body(req);
    const pend = cfg.totpPending; if (!pend) return send(res, 400, { error: 'Börja om: tryck på "Slå på tvåstegsinloggning" igen.' });
    if (!totpOk(pend, b.code)) { const d = totpSkew(pend, b.code);
      return send(res, 400, { error: d !== null ? skewMsg(d) : 'Koden stämmer inte. Kontrollera att kontot i appen har nyckeln som visas här (lägg till det på nytt om du tryckt på knappen flera gånger) och att klockan i telefonen går rätt.' }); }
    cfg.totp = pend; delete cfg.totpPending; save(); logAccess(req, 'tvåstegsinloggning påslagen'); return send(res, 200, { ok: true }); }
  if (p === '/api/2fa/disable' && m === 'POST') { const b = await body(req);
    if (!checkPw(b.password || '')) return send(res, 401, { error: 'Fel lösenord.' });
    delete cfg.totp; save(); logAccess(req, 'tvåstegsinloggning avstängd'); return send(res, 200, { ok: true }); }
  if (p === '/api/update' && m === 'GET') { let err = '';
    if (url.searchParams.get('check')) await checkUpdate(true).catch(e => { err = e.message; });
    return send(res, 200, { current: VERSION, latest: upd.latest, notes: upd.notes, available: !!upd.latest && newer(upd.latest, VERSION), method: GIT_DIR ? 'git' : 'paket',
      busy: upd.busy, step: upd.step, error: err || upd.error }); }
  if (p === '/api/update' && m === 'POST') { const b = await body(req); if (!checkPw(b.password || '')) return send(res, 401, { error: 'Fel lösenord.' });
    if (!GIT_DIR) { await checkUpdate(true); if (!newer(upd.latest, VERSION) && !b.force) return send(res, 400, { error: 'Du har redan senaste versionen.' }); }
    logAccess(req, 'uppdatering startad'); applyUpdate().catch(() => {}); return send(res, 200, { ok: true }); }
  if (p === '/api/syncusers' && m === 'GET') return send(res, 200, { users: Object.entries(syncUsers()).map(([n, u]) => ({ name: n, created: u.created, last: u.last || 0,
    devices: (u.tokens || []).length, size: ['dator', 'telefon'].reduce((t, pr) => { try { return t + fs.statSync(syncFile(n, pr)).size; } catch { return t; } }, 0) })) });
  if (p === '/api/syncusers' && m === 'POST') {
    const b = await body(req), n = syncName(b.name), us = syncUsers();
    if (b.action === 'add') { if (!validName(n)) throw new Error('Användarnamnet ska vara 2–32 tecken: a–z, 0–9, punkt, - eller _.'); if (us[n]) throw new Error('Det finns redan ett konto med det namnet.');
      const pw = newPassword(); us[n] = { pass: hashPw(pw), created: Date.now(), tokens: [] }; save(); logAccess(req, 'nytt synk-konto ' + n); return send(res, 200, { name: n, password: pw }); }
    if (!us[n]) throw new Error('Kontot finns inte.');
    if (b.action === 'reset') { const pw = newPassword(); us[n].pass = hashPw(pw); us[n].tokens = []; save(); logAccess(req, 'nytt lösenord för synk-konto ' + n); return send(res, 200, { name: n, password: pw }); }
    if (b.action === 'delete') { delete us[n]; fs.rmSync(path.join(SYNC, n), { recursive: true, force: true }); save(); logAccess(req, 'synk-konto borttaget ' + n); return send(res, 200, { ok: true }); }
    throw new Error('Okänd åtgärd.');
  }
  if (p === '/api/arcade/list' && m === 'GET') return send(res, 200, arcadeList());
  if (p === '/api/arcade/upload' && m === 'POST') return arcadeUpload(req, res, url);
  if (p === '/api/arcade/delete' && m === 'POST') { const b = await body(req); fs.rmSync(romPath(b.system, b.name), { force: true }); return send(res, 200, { ok: true }); }
  if (p === '/api/logout' && m === 'POST') { sessions.delete(tokHash(cookieTok(req))); saveSessions(); return send(res, 200, { ok: true }); }
  if (p === '/api/status' && m === 'GET') return send(res, 200, await status());
  if (p.startsWith('/api/lab/')) return labApi(req, res, url, m);
  if (p === '/api/settings' && m === 'POST') {
    const b = await body(req);
    if (b.steamcmd != null) cfg.steamcmd = clean(b.steamcmd, 400);
    if (b.serversDir) cfg.serversDir = path.resolve(clean(b.serversDir, 400));
    if (b.arcadeUrl != null) { const u = clean(b.arcadeUrl, 200).replace(/\/+$/, ''); if (u && !/^https?:\/\/[\w.:-]+$/.test(u)) throw new Error('Spelhallens adress ska se ut som https://namn.exempel.se'); cfg.arcadeUrl = u; }
    save(); return send(res, 200, { ok: true });
  }
  if (p === '/api/bot' && m === 'POST') {   // Discord-boten: token, kanal, av/på och testmeddelande
    const b = await body(req), c = cfg.bot = cfg.bot || {};
    if (typeof b.token === 'string' && b.token.trim()) { c.token = clean(b.token, 200); bot.setupFor = ''; delete c.appId; bot.user = ''; }
    if (b.removeToken) { delete c.token; delete c.appId; bot.setupFor = ''; bot.user = ''; c.on = false; }
    if (b.channel !== undefined) { const ch = String(b.channel).trim();
      if (ch && !/^\d{15,25}$/.test(ch)) throw new Error('Kanal-ID ska vara en lång sifferkod. Högerklicka på kanalen i Discord → Kopiera kanal-ID (kräver utvecklarläge).'); c.channel = ch; }
    if (b.on != null) c.on = !!b.on;
    save(); bot.error = ''; await botStart();
    if (b.test) { if (!botOn()) throw new Error('Fyll i token och kanal-ID och slå på boten först.');
      await botSay('👋 V.I.C.T.O.R. Server är kopplad. Skriv /status för att se spelservrarna.'); if (bot.error) throw new Error(bot.error); }
    return send(res, 200, { ok: true, user: bot.user, error: bot.error });
  }
  if (p === '/api/notify' && m === 'POST') {   // notisinställningar
    const b = await body(req), n = cfg.notify = cfg.notify || {};
    if (b.ntfyOn != null) n.ntfyOn = !!b.ntfyOn;
    if (b.discordOn != null) n.discordOn = !!b.discordOn;
    if (b.events && typeof b.events === 'object') { n.events = n.events || {}; for (const k of Object.keys(KINDS)) if (b.events[k] != null) n.events[k] = !!b.events[k]; }
    if (b.ntfy != null) { const u = clean(b.ntfy, 300); if (u && !/^https:\/\/[\w.-]+(:\d+)?\/[\w-]{6,64}\/?$/.test(u)) throw new Error('ntfy-adressen ska se ut som https://ntfy.sh/ditt-hemliga-amne'); n.ntfy = u; }
    if (b.discord != null) { const u = clean(b.discord, 300); if (u && !/^https:\/\/(discord|discordapp)\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(u)) throw new Error('Det ser inte ut som en Discord-webhook.');
      if (u) {   // fråga Discord om webhooken finns, och spara dess namn så att panelen kan visa vart notiserna går
        const r = await fetch(u, { signal: AbortSignal.timeout(10000) }).catch(() => null);
        if (!r || !r.ok) throw new Error('Discord känner inte igen webhooken. Kontrollera att adressen är hela och att webhooken inte är borttagen.');
        const j = await r.json().catch(() => ({})); n.discordName = String(j.name || 'webhook').slice(0, 60); n.discordOn = true;
      } else delete n.discordName;
      n.discord = u; }
    if (b.all != null) n.all = !!b.all;
    save();
    if (b.test) { try { await notify('Testnotis från V.I.C.T.O.R. Server. Notiserna fungerar.', 'info'); } catch (e) { throw new Error('Notisen gick inte fram: ' + e.message); } }
    return send(res, 200, { ok: true });
  }
  if (p === '/api/power' && m === 'POST') {   // starta om eller stäng av datorn: kräver lösenordet (och koden) igen
    const b = await body(req), ip = clientIp(req);
    if (locked(ip)) return send(res, 429, { error: 'För många försök. Vänta en stund.' });
    if (!checkPw(b.password || '') || (cfg.totp && !totpOk(cfg.totp, b.code))) { failed(ip); return send(res, 401, { error: cfg.totp ? 'Fel lösenord eller kod.' : 'Fel lösenord.' }); }
    if (!['restart', 'shutdown'].includes(b.action)) return send(res, 400, { error: 'Okänd åtgärd.' });
    logAccess(req, b.action === 'restart' ? 'omstart av datorn' : 'avstängning av datorn'); powerAction(b.action);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/drift' && m === 'POST') {   // underhållsläge och autostart
    const b = await body(req);
    if (b.maintenance != null) { cfg.maintenance = !!b.maintenance; save(); event(cfg.maintenance ? 'Underhållsläge påslaget: ingen automatisk omstart eller schemalagt arbete.' : 'Underhållsläge avslaget.', 'info', 'info'); }
    if (b.autostart != null) await setAutostart(!!b.autostart);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/events' && m === 'GET') return send(res, 200, { events: recentEvents(200) });
  if (p === '/api/steamcmd/install' && m === 'POST') { scErr = ''; installSteamcmd().catch(e => { scErr = e.message; }); return send(res, 200, { ok: true }); }
  if (p === '/api/servers' && m === 'POST') {   // lägg till eller ändra
    const b = await body(req), appId = +b.appId | 0;
    if (!clean(b.name) || appId <= 0) return send(res, 400, { error: 'Namn och Steam app-ID krävs.' });
    let s = cfg.servers.find(x => x.id === b.id);
    if (!s) { s = { id: crypto.randomBytes(4).toString('hex'), pid: 0 }; cfg.servers.push(s); }
    else if (alive(s.pid) && (clean(b.cmd, 2000) !== s.cmd)) return send(res, 400, { error: 'Stoppa servern innan startkommandot ändras.' });
    Object.assign(s, { name: clean(b.name, 60), appId, cmd: clean(b.cmd, 2000), port: portNum(b.port), queryPort: portNum(b.queryPort) });
    if (b.dir !== undefined) s.dir = b.dir ? path.resolve(clean(b.dir, 400)) : '';   // utelämnad vid ändring: mappen behålls
    const hour = v => { const n = parseInt(v, 10); return n >= 0 && n <= 23 ? n : -1; };
    if (b.backupDir !== undefined) { const d = clean(b.backupDir, 300); if (/(^|[\\/])\.\.([\\/]|$)/.test(d)) throw new Error('Mappen för säkerhetskopior får inte gå uppåt med ..'); s.backupDir = d; }
    for (const k of ['autostart', 'autorestart', 'autoUpdate']) if (b[k] !== undefined) s[k] = !!b[k];
    if (typeof b.statusPassword === 'string' && b.statusPassword) { s.statusPassword = clean(b.statusPassword, 200); R(s.id).sfToken = null; }   // tomt fält = behåll det gamla
    if (b.statusPasswordClear) { delete s.statusPassword; R(s.id).sfToken = null; }
    if (b.restartAt !== undefined) s.restartAt = hour(b.restartAt);
    if (b.backupAt !== undefined) s.backupAt = hour(b.backupAt);
    if (b.backupKeep !== undefined) s.backupKeep = Math.min(100, Math.max(1, parseInt(b.backupKeep, 10) || 7));
    save(); return send(res, 200, { ok: true, id: s.id });
  }
  const sm = p.match(/^\/api\/servers\/([a-f0-9]{8})(?:\/(start|stop|update|check|log|backups|backup|restore))?$/);
  if (sm) {
    const s = cfg.servers.find(x => x.id === sm[1]); if (!s) return send(res, 404, { error: 'Servern finns inte.' });
    if (!sm[2] && m === 'PATCH') { const b = await body(req); for (const k of ['autostart', 'autorestart', 'autoUpdate']) if (b[k] != null) s[k] = !!b[k]; save(); return send(res, 200, { ok: true }); }
    if (!sm[2] && m === 'DELETE') {   // tar bara bort den ur panelen; spelfilerna på disken rörs inte
      if (alive(s.pid)) return send(res, 400, { error: 'Stoppa servern först.' });
      cfg.servers = cfg.servers.filter(x => x !== s); rt.delete(s.id); save(); return send(res, 200, { ok: true });
    }
    if (sm[2] === 'log' && m === 'GET') return send(res, 200, { text: tail(url.searchParams.get('kind') === 'steam' ? steamLog(s) : gameLog(s)) });
    if (sm[2] === 'backups' && m === 'GET') return send(res, 200, { backups: listBackups(s), source: bkSrc(s) || '' });
    if (sm[2] === 'backup' && m === 'POST') { const name = await backupServer(s, 'manuell'); return send(res, 200, { ok: true, name }); }
    if (sm[2] === 'restore' && m === 'POST') { const b = await body(req); await restoreServer(s, String(b.name || '')); return send(res, 200, { ok: true }); }
    if (m !== 'POST') return send(res, 405, { error: 'Fel metod.' });
    if (sm[2] === 'start') { startServer(s); botSay(`🟢 **${s.name}** startas.`); }
    else if (sm[2] === 'stop') { if (alive(s.pid)) botSay(`⏹️ **${s.name}** stängs nu.`); stopServer(s); }
    else if (sm[2] === 'update') {   // är servern igång: spara och stoppa, säkerhetskopiera, uppdatera och starta igen
      const r = R(s.id); if (r.job) throw new Error('Servern arbetar redan med något. Vänta tills det är klart.');
      const was = alive(s.pid);
      if (was) { r.job = 'stopping'; r.jobText = 'Sparar och stoppar servern före uppdateringen …'; }
      (async () => {
        if (was) { try { await stopAndWait(s, 'uppdatering'); } finally { r.job = null; }
          if (alive(s.pid)) throw new Error('Servern gick inte att stoppa, så uppdateringen avbröts.'); }
        if (s.backupDir && fs.existsSync(bkSrc(s))) await backupServer(s, 'fore-uppdatering').catch(e => event(`${s.name}: ${e.message}`, 'warn', 'jobs'));
        await updateServer(s);
        if (!was) { if (r.jobText === 'Klar') botSay(`✅ **${s.name}** är uppdaterad till build ${installedBuild(s)}.`); return; }
        if (r.jobText === 'Klar') { s.wanted = true; startServer(s); event(`${s.name} uppdaterades till build ${installedBuild(s)} och startades igen.`, 'info', 'info');
          botSay(`✅ **${s.name}** är uppdaterad till build ${installedBuild(s)} och igång igen.`); }
        else event(`${s.name}: uppdateringen misslyckades och servern startades inte igen. ${r.jobText}`, 'bad', 'jobs');
      })().catch(e => { r.job = null; r.jobText = e.message; }); }
    else if (sm[2] === 'check') checkServer(s).catch(e => { R(s.id).jobText = e.message; });
    else return send(res, 404, { error: 'Okänt kommando.' });
    return send(res, 200, { ok: true });
  }
  send(res, 404, { error: 'Finns inte.' });
}
let scErr = '';
// Egen HTTPS: lägg cert.pem och key.pem i data/tls. Annars vanlig HTTP (bakom VPN eller en tunnel som sköter HTTPS).
let tls = null; try { tls = { cert: fs.readFileSync(path.join(DATA, 'tls', 'cert.pem')), key: fs.readFileSync(path.join(DATA, 'tls', 'key.pem')) }; } catch { }
const mkServer = fn => tls ? https.createServer(tls, fn) : http.createServer(fn), SCHEME = tls ? 'https' : 'http';
mkServer(arcadeServer).listen(APORT, BIND).on('error', e => console.error('Spelhallen kunde inte starta på port ' + APORT + ': ' + e.message));
mkServer(async (req, res) => {
  let url; try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(400); return res.end(); }
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Referrer-Policy', 'no-referrer');
  if (url.pathname.startsWith('/api/')) { try { await api(req, res, url); } catch (e) { if (!res.headersSent) send(res, 400, { error: e.message }); } return; }
  const rel = url.pathname === '/' ? 'index.html' : path.normalize(decodeURIComponent(url.pathname)).replace(/^[\\/]+/, ''), file = path.join(PUB, rel);
  if (!file.startsWith(PUB + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end('Finns inte'); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}).listen(PORT, BIND, () => {
  console.log(`V.I.C.T.O.R. Server igång.\n  På den här datorn:  ${SCHEME}://localhost:${PORT}`);
  for (const a of localIps()) console.log(`  I nätverket:        ${SCHEME}://${a.ip}:${PORT}`);
  console.log(`  Spelhallens spelare använder port ${APORT}.`);
  if (!cfg.pass) console.log('Inget lösenord är valt än: öppna ' + SCHEME + '://localhost:' + PORT + ' på den här datorn och välj ett.');
});

sampleCpu(); sampleNet(); startup(); beat();
botStart().catch(() => {});
setInterval(sampleCpu, 2000); setInterval(sampleNet, 2000); setInterval(() => sampleServers().catch(() => {}), 8000);
setInterval(beat, 60000); setTimeout(() => checkUpdate().catch(() => {}), 20000); setInterval(() => checkUpdate().catch(() => {}), 6 * 3600e3); setInterval(() => scheduler().catch(() => {}), 60000); setInterval(() => watchSystem().catch(() => {}), 300000);
