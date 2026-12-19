import { connect } from 'cloudflare:sockets';

const ID = 'YOUR_UUID_HERE';
const SUB_TOKEN = 'YOUR_SUB_TOKEN';
const HOST_DOMAIN = 'YOUR_WORKER_DOMAIN';
const decStr = s => new TextDecoder().decode(Uint8Array.from(atob(s), c => c.charCodeAt(0)));
const CFG = JSON.parse(decStr('eyJub2RlcyI6W3siY2MiOiJVUyIsImNvdW50cnkiOiJVbml0ZWQgU3RhdGVzIiwibmFtZSI6IlVTLVJlc2lkZW50aWFsLTEiLCJob3N0IjoiZXhhbXBsZS11cy5vcGVuZ3cubmV0IiwicG9ydCI6NDQzLCJpc3AiOiJSZXNpZGVudGlhbCBGaWJlciIsImZyYXVkIjowLCJlbnRyeSI6IjEwNC4xNy4xMjIuMjk6NDQzIn0seyJjYyI6IkpQIiwiY291bnRyeSI6IkphcGFuIiwibmFtZSI6IkpQLVJlc2lkZW50aWFsLTEiLCJob3N0IjoiZXhhbXBsZS1qcC5vcGVuZ3cubmV0IiwicG9ydCI6NDQzLCJpc3AiOiJSZXNpZGVudGlhbCBGaWJlciIsImZyYXVkIjozLCJlbnRyeSI6IjEwNC4xNy4xODUuNjg6NDQzIn1dLCJyZW1hcCI6W10sImJhY2t1cHMiOltdLCJoYyI6W1siZXhhbXBsZS11cy5vcGVuZ3cubmV0OjQ0MyIsIlVuaXRlZCBTdGF0ZXMiXSxbImV4YW1wbGUtanAub3Blbmd3Lm5ldDo0NDMiLCJKYXBhbiJdXSwiZW50cmllcyI6WyIxMDQuMTcuMTIyLjI5OjQ0MyIsIjE3Mi42Ni40NC45ODoyMDgzIiwiMTA0LjE3LjE4NS42ODo0NDMiLCIxMDQuMTcuMTYyLjM6NDQzIiwiMTA0LjE2LjE1MS41OjQ0MyIsIjE2Mi4xNTkuMTQwLjExNjoyMDgzIiwiMTYyLjE1OS4xMjguMjUzOjIwNTMiXX0='));
let NODES = CFG.nodes;
let REMAP_HOST = new Map(CFG.remap);
let BACKUPS = new Map(CFG.backups);
let HOST_COUNTRY = new Map(CFG.hc);
let poolMeta = { source: 'cfg', updatedAt: '', loadedAt: 0, count: NODES.length };
const POOL_KV_KEY = atob('U1NUUF9QT09M');
const POOL_CACHE_TTL = 60000;
const toMapEntries = v => Array.isArray(v) ? v : (v && typeof v === 'object' ? Object.entries(v) : []);
const loadPoolFromKv = async (env, force = false) => {
  if (!force && poolMeta.source === 'kv' && (Date.now() - poolMeta.loadedAt) < POOL_CACHE_TTL) return poolMeta;
  try {
    const j = await env?.ENTRIES_KV?.get?.(POOL_KV_KEY, 'json');
    if (j && Array.isArray(j.nodes) && j.nodes.length > 0) {
      NODES = j.nodes;
      if (j.backups) BACKUPS = new Map(toMapEntries(j.backups));
      if (j.hc) HOST_COUNTRY = new Map(toMapEntries(j.hc));
      if (j.remap) REMAP_HOST = new Map(toMapEntries(j.remap));
      poolMeta = { source: 'kv', updatedAt: j.updatedAt || '', loadedAt: Date.now(), count: NODES.length };
    }
  } catch {}
  return poolMeta;
};
const FALLBACK_ENTRIES = (CFG.entries && CFG.entries.length) ? CFG.entries : ['172.64.147.8:443','172.66.44.98:2083','162.159.128.253:2053'];
let liveEntries = FALLBACK_ENTRIES.slice();
let entriesMeta = { source: 'cfg', updatedAt: 0 };
const ENTRIES_KV_KEY = 'preferred_entries';
const parseEntriesPayload = raw => {
  if (!raw) return null;
  try {
    const j = JSON.parse(raw);
    const arr = Array.isArray(j) ? j : j.entries;
    if (!Array.isArray(arr) || !arr.length) return null;
    const cleaned = [...new Set(arr.map(String).map(s => s.trim()).filter(s => /^\d+\.\d+\.\d+\.\d+:(443|2053|2083|8443|2096)$/.test(s)))];
    return cleaned.length ? cleaned : null;
  } catch {
    const cleaned = [...new Set(String(raw).split(/[\r\n,]+/).map(s => s.trim()).filter(s => /^\d+\.\d+\.\d+\.\d+:(443|2053|2083|8443|2096)$/.test(s)))];
    return cleaned.length ? cleaned : null;
  }
};
const loadEntriesFromKv = async env => {
  try {
    const raw = await env?.ENTRIES_KV?.get?.(ENTRIES_KV_KEY);
    const parsed = parseEntriesPayload(raw);
    if (parsed) { liveEntries = parsed; entriesMeta = { source: 'kv', updatedAt: Date.now() }; }
  } catch {}
};
const saveEntriesToKv = async (env, entries, note = '') => {
  if (!env?.ENTRIES_KV) return false;
  const body = JSON.stringify({ entries, updatedAt: new Date().toISOString(), note });
  await env.ENTRIES_KV.put(ENTRIES_KV_KEY, body);
  liveEntries = entries.slice();
  entriesMeta = { source: 'kv', updatedAt: Date.now(), note };
  return true;
};
/** Soft daily refresh: pull community preferred-IP top list when KV is stale (>20h). China-verified PINNED via /entries-TOKEN overrides this. */
const refreshEntriesSoft = async env => {
  const age = Date.now() - (entriesMeta.updatedAt || 0);
  if (entriesMeta.source === 'kv' && age < 20 * 3600 * 1000) return liveEntries;
  await loadEntriesFromKv(env);
  if (entriesMeta.source === 'kv' && (Date.now() - entriesMeta.updatedAt) < 20 * 3600 * 1000) return liveEntries;
  try {
    const txt = await fetch(atob('aHR0cHM6Ly9yYXcuZ2l0aHVidXNlcmNvbnRlbnQuY29tL0xhbmNlbG90UmFyL2Jlc3QtY2YtaXBzL21haW4vYmVzdC1jZi1pcC1zY2FubmVkLXRvcDIwLnR4dA=='), { cf: { cacheTtl: 3600 } }).then(r => r.text());
    const ports = [443, 2083, 2053];
    const ips = [];
    for (const line of txt.split(/\r?\n/)) {
      const m = line.match(/(\d+\.\d+\.\d+\.\d+)/);
      if (m && !ips.includes(m[1])) ips.push(m[1]);
      if (ips.length >= 8) break;
    }
    if (ips.length >= 4) {
      const entries = ips.map((ip, i) => `${ip}:${ports[i % ports.length]}`);
      await saveEntriesToKv(env, entries, 'community-soft');
    }
  } catch {}
  return liveEntries;
};

const enc = new TextEncoder(), dec = new TextDecoder(), E = new Uint8Array(0);
const u16 = (b, o = 0) => (b[o] << 8) | b[o + 1], u32 = (b, o = 0) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const cat = (...a) => { const r = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); a.reduce((o, x) => (r.set(x, o), o + x.length), 0); return r; };
const csum = b => { let s = 0, i = 0; for (; i + 1 < b.length; i += 2) s += u16(b, i); if (i < b.length) s += b[i] << 8; while (s >> 16) s = (s & 0xFFFF) + (s >> 16); return (~s) & 0xFFFF; };
const tunData = d => { const l = d.length + 6, f = new Uint8Array(l); f[0] = 0x10; f[2] = (l >> 8) | 0x80; f[3] = l & 0xFF; f[4] = 0xFF; f[5] = 0x03; f.set(d, 6); return f; };
const tunCtrl = (t, a = []) => {
  let al = 0; for (const x of a) al += 4 + x.data.length; const l = 8 + al, f = new Uint8Array(l), v = new DataView(f.buffer);
  f[0] = 0x10; f[1] = 0x01; v.setUint16(2, l | 0x8000); v.setUint16(4, t); v.setUint16(6, a.length);
  let o = 8; for (const x of a) { f[o + 1] = x.id; v.setUint16(o + 2, 4 + x.data.length); f.set(x.data, o + 4); o += 4 + x.data.length; } return f;
};
const linkFrame = (pr, c, id, opts = []) => {
  let ol = 0; for (const o of opts) ol += 2 + o.data.length; const l = 4 + ol, f = new Uint8Array(2 + l), v = new DataView(f.buffer);
  v.setUint16(0, pr); f[2] = c; f[3] = id; v.setUint16(4, l); let o = 6; for (const x of opts) { f[o] = x.type; f[o + 1] = 2 + x.data.length; f.set(x.data, o + 2); o += 2 + x.data.length; } return f;
};
const authFrame = (id, u, p) => {
  const ub = enc.encode(u), pb = enc.encode(p), l = 6 + ub.length + pb.length, f = new Uint8Array(2 + l), v = new DataView(f.buffer);
  v.setUint16(0, 0xc023); f[2] = 1; f[3] = id; v.setUint16(4, l); f[6] = ub.length; f.set(ub, 7); f[7 + ub.length] = pb.length; f.set(pb, 8 + ub.length); return f;
};
const findOpt = (d, t) => { for (let i = 0; i + 2 <= d.length;) { const l = d[i + 1]; if (l < 2 || i + l > d.length) return null; if (d[i] === t) return d.subarray(i + 2, i + l); i += l; } return null; };

const staticDns = new Map([['cp.cloudflare.com', '104.16.132.229'], ['one.one.one.one', '1.1.1.1'], ['api.ipify.org', '172.67.74.152'], ['icanhazip.com', '104.18.114.97']]);
const dnsCache = new Map();
const resolveIP = async h => {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return h;
  if (staticDns.has(h)) return staticDns.get(h);
  const now = Date.now(), cached = dnsCache.get(h);
  if (cached && cached.exp > now) return cached.ip;
  for (const u of [atob('aHR0cHM6Ly8xLjEuMS4xL2Rucy1xdWVyeQ=='), atob('aHR0cHM6Ly9jbG91ZGZsYXJlLWRucy5jb20vZG5zLXF1ZXJ5')]) {
    try {
      const j = await fetch(`${u}?name=${encodeURIComponent(h)}&type=A`, { headers: { Accept: atob('YXBwbGljYXRpb24vZG5zLWpzb24=') } }).then(r => r.json());
      const ip = j.Answer?.find(a => a.type === 1)?.data;
      if (ip) { if (dnsCache.size > 512) dnsCache.clear(); dnsCache.set(h, { ip, exp: now + 300000 }); return ip; }
    } catch {}
  }
  if (h.endsWith('gstatic.com') || h.endsWith('google.com')) return '142.251.150.120';
  throw new Error('DNS failed');
};

const tunRgx = new RegExp(atob('KD86XC9zXC98c3N0cDpcL1wvfFwvc3N0cFwvfFs/Jl1zc3RwPSg/OnNzdHA6XC9cLyk/KSg/OlteQC8/JiNcc10rQCk/KFthLXpBLVowLTkuLV0rKTooXGQrKQ=='), 'i');
const getTun = u => {
  try {
    const m = decodeURIComponent(u).match(tunRgx);
    if (m) return { host: m[1], port: +m[2] };
  } catch {}
  return { host: NODES[0].host, port: NODES[0].port };
};

const deadHosts = new Map();
const DEAD_TTL = 600000;
const isDead = hp => {
  const t = deadHosts.get(hp);
  if (!t) return false;
  if (Date.now() - t > DEAD_TTL) { deadHosts.delete(hp); return false; }
  return true;
};
const markDead = hp => deadHosts.set(hp, Date.now());
const markAlive = hp => deadHosts.delete(hp);

const livePoolByCountry = new Map();
let lastPoolSync = 0;
const refreshLivePool = async () => {
  const now = Date.now();
  if (now - lastPoolSync < 600000) return;
  lastPoolSync = now;
  try {
    const sfx = atob('Lm9wZW5ndy5uZXQ=');
    const txt = await fetch(atob('aHR0cHM6Ly9yYXcuZ2l0aHVidXNlcmNvbnRlbnQuY29tL3NkaXNlL3ZwbmdhdGUvbWFpbi92cG5nYXRlX3Rlc3RlZC5jc3Y=')).then(r => r.text());
    const lines = txt.split(/\r?\n/).slice(1);
    const map = new Map();
    for (const line of lines) {
      if (!line) continue;
      const p = line.split(',');
      if (p.length < 5) continue;
      const cc = p[0], host = p[1], port = Number(p[4]);
      if (!host.endsWith(sfx) || !port) continue;
      const hp = `${host}:${port}`;
      if (!map.has(cc)) map.set(cc, []);
      const arr = map.get(cc);
      if (arr.length < 8 && !arr.includes(hp)) arr.push(hp);
    }
    for (const [k, v] of map.entries()) livePoolByCountry.set(k, v);
  } catch {}
};

const openTun = (h, p) => {
  const sock = connect({ hostname: h, port: p }, { secureTransport: 'on', allowHalfOpen: false });
  const wr = sock.writable.getWriter(), rd = sock.readable.getReader();
  let buf = E, id = 0, myIp = null;
  const nextId = () => (id = (id + 1) & 0xFF);
  const need = async n => { while (buf.length < n) { const { value, done } = await rd.read(); if (done) throw 0; buf = buf.length ? cat(buf, value) : value; } };
  const readN = async n => { await need(n); const r = buf.subarray(0, n); buf = buf.subarray(n); return r; };
  const readLine = async () => { for (;;) { const i = buf.indexOf(10); if (i >= 0) { const l = dec.decode(buf.subarray(0, i)).replace(/\r$/, ''); buf = buf.subarray(i + 1); return l; } const { value, done } = await rd.read(); if (done) throw 0; buf = buf.length ? cat(buf, value) : value; } };
  const readPkt = async () => { const hd = await readN(4), l = u16(hd, 2) & 0x0FFF; return { ctrl: (hd[1] & 1) === 1, body: l > 4 ? await readN(l - 4) : E }; };
  const parseLink = d => {
    const o = d.length >= 2 && d[0] === 0xFF && d[1] === 0x03 ? 2 : 0; if (d.length - o < 4) return null; const pr = u16(d, o);
    if (pr === 0x0021) return { protocol: pr, ip: d.subarray(o + 2), raw: d.subarray(o) };
    return d.length - o < 6 ? null : { protocol: pr, code: d[o + 2], id: d[o + 3], payload: d.subarray(o + 6), raw: d.subarray(o) };
  };
  const establish = async () => {
    if (myIp) return myIp;
    const cred = atob('dnBu');
    const req = enc.encode(atob('U1NUUF9EVVBMRVhfUE9TVCAvc3JhX3tCQTE5NTk4MC1DRDQ5LTQ1OGItOUUyMy1DODRFRTBBRENENzV9LyBIVFRQLzEuMQ0KSG9zdDog') + h + atob('DQpDb250ZW50LUxlbmd0aDogMTg0NDY3NDQwNzM3MDk1NTE2MTUNClNTVFBDT1JSRUxBVElPTklEOiB7') + crypto.randomUUID() + atob('fQ0KDQo='));
    const mru = new Uint8Array([5, 220]);
    await wr.write(cat(req, tunCtrl(0x0001, [{ id: 1, data: new Uint8Array([0, 1]) }]), tunData(linkFrame(0xc021, 1, nextId(), [{ type: 1, data: mru }]))));
    const st = await readLine(); if (!st.includes('200')) throw 0; while ((await readLine()) !== '') {}
    let authed = false;
    for (let i = 0; i < 200 && !myIp; i++) {
      const pk = await readPkt();
      if (pk.ctrl) { if (pk.body.length >= 2 && u16(pk.body, 0) === 0x0008) await wr.write(tunCtrl(0x0009)); continue; }
      const pp = parseLink(pk.body); if (!pp) continue;
      if (pp.protocol === 0xc021) {
        if (pp.code === 1) {
          const a = new Uint8Array(pp.raw); a[2] = 2;
          if (!authed) { await wr.write(cat(tunData(a), tunData(authFrame(nextId(), cred, cred)))); authed = true; }
          else await wr.write(tunData(a));
        } else if (pp.code === 2) {
          if (!authed) { await wr.write(tunData(authFrame(nextId(), cred, cred))); authed = true; }
        } else if (pp.code === 9) { const a = new Uint8Array(pp.raw); a[2] = 10; await wr.write(tunData(a)); }
      } else if (pp.protocol === 0xc023 && pp.code === 2) {
        await wr.write(tunData(linkFrame(0x8021, 1, nextId(), [{ type: 3, data: new Uint8Array(4) }])));
      } else if (pp.protocol === 0x8021) {
        if (pp.code === 1) { const a = new Uint8Array(pp.raw); a[2] = 2; await wr.write(tunData(a)); }
        else if (pp.code === 3) { const o = findOpt(pp.payload, 3); if (o) await wr.write(tunData(linkFrame(0x8021, 1, nextId(), [{ type: 3, data: o }]))); }
        else if (pp.code === 2) { const o = findOpt(pp.payload, 3); if (o) { myIp = `${o[0]}.${o[1]}.${o[2]}.${o[3]}`; await wr.write(tunCtrl(0x0004, [{ id: 2, data: new Uint8Array(112) }])); } }
      }
    }
    if (!myIp) throw 0; return myIp;
  };
  return { sock, wr, rd, establish, readPkt, parseLink };
};

const resolveCandidates = (host, port) => {
  const origKey = `${host}:${port}`;
  const remapped = REMAP_HOST.get(origKey) || origKey;
  const backups = BACKUPS.get(remapped) || BACKUPS.get(origKey) || [];
  const cc = HOST_COUNTRY.get(remapped) || HOST_COUNTRY.get(origKey);
  const dyn = cc ? (livePoolByCountry.get(cc) || []) : [];
  const all = [remapped, ...backups, ...dyn];
  const uniq = [...new Set(all)];
  const aliveList = uniq.filter(hp => !isDead(hp));
  const list = aliveList.length ? aliveList : uniq;
  return list.map(hp => { const idx = hp.lastIndexOf(':'); return [hp.slice(0, idx), Number(hp.slice(idx + 1)), hp]; });
};

const establishFastTun = (host, port) => {
  const cands = resolveCandidates(host, port).slice(0, 3);
  return new Promise(resolve => {
    let settled = false, pending = cands.length;
    const done = () => { if (--pending <= 0 && !settled) { settled = true; resolve(null); } };
    cands.forEach(([h, p, hp], idx) => {
      const delay = idx === 0 ? 0 : idx === 1 ? 2200 : 3800;
      setTimeout(async () => {
        if (settled) return done();
        const tun = openTun(h, p);
        try {
          const vip = await Promise.race([tun.establish(), new Promise((_, j) => setTimeout(() => j(0), 4800))]);
          markAlive(hp);
          if (!settled) { settled = true; resolve({ tun, vip, h, p, hp }); } else { try { tun.sock.close(); } catch {} }
        } catch { markDead(hp); try { tun.sock.close(); } catch {} done(); }
      }, delay);
    });
  });
};

const csumRange = (b, start, end, init = 0) => {
  let s = init, i = start;
  for (; i + 1 < end; i += 2) s += (b[i] << 8) | b[i + 1];
  if (i < end) s += b[i] << 8;
  while (s >> 16) s = (s & 0xFFFF) + (s >> 16);
  return (~s) & 0xFFFF;
};

const makeTcp = (tun, vip, tIp, tPort) => {
  const sIp = new Uint8Array(vip.split('.').map(Number)), dIp = new Uint8Array(tIp.split('.').map(Number)), sp = 20000 + ((Math.random() * 40000) | 0);
  const pseudoBase = ((sIp[0] << 8) | sIp[1]) + ((sIp[2] << 8) | sIp[3]) + ((dIp[0] << 8) | dIp[1]) + ((dIp[2] << 8) | dIp[3]) + 6;
  let seq = (Math.random() * 0xFFFFFFFF) >>> 0, ack = 0, peerSack = false, winScaled = false, ipId = (Math.random() * 65536) | 0;
  const SYN_OPTS = new Uint8Array([2, 4, 5, 120, 4, 2, 1, 3, 3, 4, 1, 1]);
  const frame = (flags, data = E, opts = E, winVal = 49152) => {
    const ol = opts.length, dl = data.length, thl = 20 + ol, tl = thl + dl, il = 20 + tl, f = new Uint8Array(28 + tl), v = new DataView(f.buffer);
    f[0] = 0x10; f[2] = ((il + 8) >> 8) | 0x80; f[3] = (il + 8) & 0xFF; f[4] = 0xFF; f[5] = 0x03; f[6] = 0x00; f[7] = 0x21;
    f[8] = 0x45; v.setUint16(10, il); v.setUint16(12, (ipId = (ipId + 1) & 0xFFFF)); f[14] = 0x40; f[16] = 64; f[17] = 6;
    f[20] = sIp[0]; f[21] = sIp[1]; f[22] = sIp[2]; f[23] = sIp[3];
    f[24] = dIp[0]; f[25] = dIp[1]; f[26] = dIp[2]; f[27] = dIp[3];
    v.setUint16(18, csumRange(f, 8, 28));
    v.setUint16(28, sp); v.setUint16(30, tPort); v.setUint32(32, seq); v.setUint32(36, ack);
    f[40] = (thl >> 2) << 4; f[41] = flags; v.setUint16(42, winScaled ? winVal : 65535);
    if (ol) f.set(opts, 48);
    if (dl) f.set(data, 48 + ol);
    v.setUint16(44, csumRange(f, 28, 28 + tl, pseudoBase + tl));
    return f;
  };
  const match = ipPkt => {
    if (ipPkt.length < 40 || (ipPkt[0] >> 4) !== 4 || ipPkt[9] !== 6) return null;
    const ihl = (ipPkt[0] & 0x0F) * 4; if (ipPkt.length < ihl + 20) return null;
    if (ipPkt[12] !== dIp[0] || ipPkt[13] !== dIp[1] || ipPkt[14] !== dIp[2] || ipPkt[15] !== dIp[3]) return null;
    if (u16(ipPkt, ihl) !== tPort || u16(ipPkt, ihl + 2) !== sp) return null;
    const doff = (ipPkt[ihl + 12] >> 4) * 4, ipLen = Math.min(ipPkt.length, u16(ipPkt, 2));
    return { seq: u32(ipPkt, ihl + 4), flags: ipPkt[ihl + 13], opts: doff > 20 ? ipPkt.subarray(ihl + 20, ihl + doff) : E, payload: ipLen > ihl + doff ? ipPkt.subarray(ihl + doff, ipLen) : E };
  };
  const buildSend = data => {
    if (data.length <= 1360) { const f = frame(0x18, data); seq = (seq + data.length) >>> 0; return f; }
    const out = [];
    for (let o = 0; o < data.length; o += 1360) { const ch = data.subarray(o, Math.min(o + 1360, data.length)); out.push(frame(0x18, ch)); seq = (seq + ch.length) >>> 0; }
    return out.length ? cat(...out) : E;
  };
  const handshake = async (init = E) => {
    await tun.wr.write(frame(0x02, E, SYN_OPTS, 65535)); seq = (seq + 1) >>> 0;
    for (let r = 0; r < 400; r++) {
      const pk = await tun.readPkt();
      if (pk.ctrl) { if (pk.body.length >= 2 && u16(pk.body, 0) === 0x0008) await tun.wr.write(tunCtrl(0x0009)); continue; }
      const pp = tun.parseLink(pk.body); if (!pp) continue;
      if (pp.protocol === 0xc021 && pp.code === 9) { const a = new Uint8Array(pp.raw); a[2] = 10; await tun.wr.write(tunData(a)); continue; }
      if (pp.protocol !== 0x0021) continue;
      const m = match(pp.ip); if (!m || (m.flags & 0x12) !== 0x12) continue;
      for (let q = 0; q + 1 < m.opts.length;) {
        const k = m.opts[q]; if (k === 0) break; if (k === 1) { q++; continue; }
        const l = m.opts[q + 1]; if (l < 2 || q + l > m.opts.length) break;
        if (k === 3) winScaled = true;
        else if (k === 4) peerSack = true;
        q += l;
      }
      ack = (m.seq + 1) >>> 0;
      const ackFrame = frame(0x10);
      await tun.wr.write(init.length ? cat(ackFrame, buildSend(init)) : ackFrame);
      return;
    }
    throw 0;
  };
  const send = async data => {
    const pkt = buildSend(data);
    if (pkt.length) await tun.wr.write(pkt);
  };
  const sendAck = async (sackBlocks = null, winVal = 49152) => {
    if (peerSack && sackBlocks && sackBlocks.length) {
      const n = Math.min(3, sackBlocks.length);
      const opts = new Uint8Array(4 + n * 8), dv = new DataView(opts.buffer);
      opts[0] = 1; opts[1] = 1; opts[2] = 5; opts[3] = 2 + n * 8;
      for (let i = 0; i < n; i++) { dv.setUint32(4 + i * 8, sackBlocks[i][0] >>> 0); dv.setUint32(8 + i * 8, sackBlocks[i][1] >>> 0); }
      await tun.wr.write(frame(0x10, E, opts, winVal));
    } else {
      await tun.wr.write(frame(0x10, E, E, winVal));
    }
  };
  return { handshake, send, sendAck, match, get ack() { return ack; }, set ack(v) { ack = v >>> 0; } };
};
const tunConn = async (host, port, tHost, tPort, init = E, preTun = null) => {
  const tIpPromise = resolveIP(tHost);
  const tryWithTun = async (tun, vip, tIp) => {
    const tcp = makeTcp(tun, vip, tIp, tPort);
    await Promise.race([tcp.handshake(init), new Promise((_, j) => setTimeout(() => j(new Error('tcp_timeout')), 3400))]);
    return { tun, tcp };
  };
  const tryFresh = async (h, p, hp, tIp) => {
    const tun = openTun(h, p);
    try {
      const vip = await Promise.race([tun.establish(), new Promise((_, j) => setTimeout(() => j(new Error('t_timeout')), 4200))]);
      const res = await tryWithTun(tun, vip, tIp);
      markAlive(hp);
      return res;
    } catch (e) { markDead(hp); try { tun.sock.close(); } catch {} throw e; }
  };
  const [w, tIp] = await Promise.all([preTun ? preTun : Promise.resolve(null), tIpPromise]);
  if (w && w.tun && w.vip) {
    try { return await tryWithTun(w.tun, w.vip, tIp); }
    catch { markDead(w.hp); try { w.tun.sock.close(); } catch {} }
  }
  const cands = resolveCandidates(host, port);
  for (const [h, p, hp] of cands.slice(0, 2)) {
    if (w && w.hp === hp) continue;
    try { return await tryFresh(h, p, hp, tIp); } catch {}
  }
  throw new Error('All gateways failed');
};

const parseHdr = b => {
  if (b.length < 24) return null;
  const ver = b[0], al = b[17], cmd = b[18 + al];
  if (cmd !== 1 && cmd !== 2) return null;
  let o = 19 + al; const port = u16(b, o); o += 2; const at = b[o++]; let host = '';
  if (at === 1) { host = `${b[o]}.${b[o + 1]}.${b[o + 2]}.${b[o + 3]}`; o += 4; }
  else if (at === 2) { const l = b[o++]; host = dec.decode(b.subarray(o, o + l)); o += l; }
  else if (at === 3) { const p = []; for (let i = 0; i < 8; i++) p.push(u16(b, o + i * 2).toString(16)); host = p.join(':'); o += 16; }
  return { ver, cmd, host, port, raw: b.subarray(o) };
};

const b64ToU8 = s => { try { const b = atob(s.replace(/-/g, '+').replace(/_/g, '/')), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; } catch { return E; } };

const probeGw = async (host, port) => {
  const t0 = Date.now(), tun = openTun(host, port);
  try {
    const vip = await Promise.race([tun.establish(), new Promise((_, j) => setTimeout(() => j(new Error('timeout')), 4500))]);
    return { ok: true, host, port, vip, ms: Date.now() - t0 };
  } catch (e) { return { ok: false, host, port, err: String(e.message || e), ms: Date.now() - t0 }; }
  finally { try { tun.sock.close(); } catch {} }
};

const buildSub = async (url, raw, env) => {
  await Promise.all([loadEntriesFromKv(env), loadPoolFromKv(env)]);
  const entries = liveEntries.length ? liveEntries : FALLBACK_ENTRIES;
  const host = url.hostname || HOST_DOMAIN;
  const pre = atob('dmxlc3M6Ly8=');
  const links = [];
  let ei = 0;
  for (const n of NODES) {
    const [h, p] = resolveCandidates(n.host, n.port)[0];
    const path = encodeURIComponent(`/s/${h}:${p}?ed=2560`);
    const name = encodeURIComponent(n.name);
    const entry = entries[ei % entries.length]; ei++;
    const nofrag = url.searchParams.get('nofrag') === '1' || url.searchParams.get('frag') === '0';
    const tail = nofrag ? '&encryption=none&alpn=http%2F1.1' : '&fragment=1%2C40-60%2C30-50%2Ctlshello&encryption=none&alpn=';
    links.push(`${pre}${ID}@${entry}?security=tls&type=ws&host=${host}&fp=chrome&sni=${host}&path=${path}${tail}#${name}`);
  }
  const body = links.join('\n');
  return new Response(raw ? body : btoa(unescape(encodeURIComponent(body))), { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'Access-Control-Allow-Origin': '*' } });
};

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      await refreshLivePool();
      await refreshEntriesSoft(env);
    })());
  },
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === `/sub-${SUB_TOKEN}`) return buildSub(url, url.searchParams.get('raw') === '1', env);
    if (url.pathname === `/json-${SUB_TOKEN}`) {
      await Promise.all([loadEntriesFromKv(env), loadPoolFromKv(env, true)]);
      return Response.json({ service: 'home-net-gw', countries: [...new Set(NODES.map(n => n.country))].length, count: NODES.length, poolMeta, entries: liveEntries, entriesMeta, deadCount: deadHosts.size, activeNodes: NODES });
    }
    if (url.pathname === `/entries-${SUB_TOKEN}`) {
      if (req.method === 'GET') {
        await loadEntriesFromKv(env);
        return Response.json({ entries: liveEntries, meta: entriesMeta });
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        const text = await req.text();
        const parsed = parseEntriesPayload(text);
        if (!parsed) return Response.json({ ok: false, err: 'bad entries' }, { status: 400 });
        const note = (url.searchParams.get('note') || 'manual').slice(0, 64);
        const saved = await saveEntriesToKv(env, parsed, note);
        return Response.json({ ok: true, saved, count: parsed.length, entries: parsed, meta: entriesMeta });
      }
      return new Response('method', { status: 405 });
    }
    if (url.pathname === `/probe-${SUB_TOKEN}`) {
      await loadPoolFromKv(env);
      const h = url.searchParams.get('host');
      if (h) return Response.json(await probeGw(h, +(url.searchParams.get('port') || 443)));
      const targets = (url.searchParams.get('targets') || '').split(',').filter(Boolean);
      const list = targets.length ? targets.map(t => { const [th, tp] = t.split(':'); return { host: th, port: +(tp || 443) }; }) : NODES;
      const res = await Promise.all(list.map(n => probeGw(n.host, n.port)));
      return Response.json({ alive: res.filter(r => r.ok), all: res });
    }
    if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    await loadPoolFromKv(env);
    const targetTun = getTun(req.url);
    const [sH, sP] = [targetTun.host, targetTun.port];
    const [client, ws] = Object.values(new WebSocketPair());
    ws.accept();
    const preTun = establishFastTun(sH, sP);
    const edHdr = req.headers.get(atob('c2VjLXdlYnNvY2tldC1wcm90b2NvbA==')) || '';
    const edBuf = edHdr ? b64ToU8(edHdr.split(',')[0].trim()) : E;
    let tcpSession = null, dnsHandler = null, closed = false, pending = [];
    const closeAll = () => { if (closed) return; closed = true; try { ws.close(); } catch {} try { tcpSession?.tun.sock.close(); } catch {} };
    const handleFirst = async chunk => {
      const v = parseHdr(chunk); if (!v) return closeAll();
      const hdr = new Uint8Array([v.ver, 0]);
      if (v.cmd === 2) {
        preTun.then(w => { try { w?.tun?.sock?.close(); } catch {} }).catch(() => {});
        if (v.port !== 53) return closeAll();
        ws.send(hdr);
        dnsHandler = async d => {
          if (d.length <= 2) return;
          const q = d.subarray(2, 2 + u16(d, 0));
          const res = new Uint8Array(await fetch(atob('aHR0cHM6Ly8xLjEuMS4xL2Rucy1xdWVyeQ=='), { method: 'POST', headers: { 'content-type': atob('YXBwbGljYXRpb24vZG5zLW1lc3NhZ2U=') }, body: q }).then(r => r.arrayBuffer()));
          ws.send(cat(new Uint8Array([res.length >> 8, res.length & 0xff]), res));
        };
        if (v.raw.length > 2) await dnsHandler(v.raw);
        for (const p of pending) await dnsHandler(p);
        pending = [];
        return;
      }
      try {
        tcpSession = await tunConn(sH, sP, v.host, v.port, v.raw, preTun);
        ws.send(hdr);
        for (const p of pending) await tcpSession.tcp.send(p);
        pending = [];
        (async () => {
          const ooo = new Map();
          const sack = [];
          let oooBytes = 0, unacked = 0, ackTimer = null, stallTimer = null, stallRetries = 0, finSeq = null;
          const MAX_OOO_PKTS = 512, MAX_OOO_BYTES = 1048576;
          const clearTimers = () => {
            if (ackTimer) { clearTimeout(ackTimer); ackTimer = null; }
            if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
          };
          const addSack = (l, r) => {
            for (let i = 0; i < sack.length; i++) {
              const [sl, sr] = sack[i];
              if (((l - sr) | 0) <= 0 && ((r - sl) | 0) >= 0) {
                if (((l - sl) | 0) < 0) sack[i][0] = l >>> 0;
                if (((r - sr) | 0) > 0) sack[i][1] = r >>> 0;
                return;
              }
            }
            sack.unshift([l >>> 0, r >>> 0]);
            if (sack.length > 3) sack.length = 3;
          };
          const trimSack = cur => {
            for (let i = sack.length - 1; i >= 0; i--) {
              if (((sack[i][1] - cur) | 0) <= 0) sack.splice(i, 1);
              else if (((sack[i][0] - cur) | 0) < 0) sack[i][0] = cur >>> 0;
            }
          };
          const dynWin = () => Math.max(4096, 49152 - ((oooBytes >> 4) | 0));
          const armStall = () => {
            if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
            if (!ooo.size || closed) { stallRetries = 0; return; }
            stallTimer = setTimeout(async () => {
              stallTimer = null;
              if (closed || !ooo.size || stallRetries >= 6) return;
              stallRetries++;
              try { await tcpSession.tcp.sendAck(sack.length ? sack : null, dynWin()); } catch {}
              armStall();
            }, 350);
          };
          const drainOoo = chunks => {
            while (ooo.size) {
              const cur = tcpSession.tcp.ack;
              const nd = ooo.get(cur);
              if (nd) {
                ooo.delete(cur); oooBytes -= nd.length;
                tcpSession.tcp.ack = (cur + nd.length) >>> 0;
                chunks.push(nd);
                continue;
              }
              break;
            }
            if (ooo.size) {
              const cur = tcpSession.tcp.ack;
              for (const [sq, nd] of ooo.entries()) {
                const df = (sq - cur) | 0;
                if (df <= 0) {
                  ooo.delete(sq); oooBytes -= nd.length;
                  const endOff = df + nd.length;
                  if (endOff > 0) {
                    const part = df === 0 ? nd : nd.subarray(-df);
                    tcpSession.tcp.ack = (cur + part.length) >>> 0;
                    chunks.push(part);
                    drainOoo(chunks);
                  }
                  break;
                }
              }
            }
            trimSack(tcpSession.tcp.ack);
          };
          try {
            for (;;) {
              const pk = await tcpSession.tun.readPkt();
              if (pk.ctrl) { if (pk.body.length >= 2 && u16(pk.body, 0) === 0x0008) await tcpSession.tun.wr.write(tunCtrl(0x0009)); continue; }
              const pp = tcpSession.tun.parseLink(pk.body); if (!pp) continue;
              if (pp.protocol === 0xc021 && pp.code === 9) { const a = new Uint8Array(pp.raw); a[2] = 10; await tcpSession.tun.wr.write(tunData(a)); continue; }
              if (pp.protocol !== 0x0021) continue;
              const m = tcpSession.tcp.match(pp.ip); if (!m) continue;
              if (m.flags & 0x04) { clearTimers(); closeAll(); break; }
              const d = m.payload;
              if (d.length > 0) {
                const diff = (m.seq - tcpSession.tcp.ack) | 0;
                const chunks = [];
                let immediateAck = false;
                if (diff === 0) {
                  tcpSession.tcp.ack = (tcpSession.tcp.ack + d.length) >>> 0;
                  chunks.push(d);
                  if (ooo.size) { drainOoo(chunks); immediateAck = true; }
                  stallRetries = 0;
                } else if (diff < 0) {
                  if (diff + d.length > 0) {
                    const nd = d.subarray(-diff);
                    tcpSession.tcp.ack = (tcpSession.tcp.ack + nd.length) >>> 0;
                    chunks.push(nd);
                    if (ooo.size) drainOoo(chunks);
                    stallRetries = 0;
                  }
                  immediateAck = true;
                } else {
                  if (ooo.size < MAX_OOO_PKTS && oooBytes + d.length <= MAX_OOO_BYTES) {
                    const prev = ooo.get(m.seq);
                    if (!prev || d.length > prev.length) {
                      if (prev) oooBytes -= prev.length;
                      ooo.set(m.seq, new Uint8Array(d));
                      oooBytes += d.length;
                    }
                    addSack(m.seq, (m.seq + d.length) >>> 0);
                  }
                  immediateAck = true;
                }
                if (chunks.length) ws.send(chunks.length === 1 ? chunks[0] : cat(...chunks));
                if (immediateAck || ++unacked >= 4 || d.length < 1200) {
                  unacked = 0;
                  if (ackTimer) { clearTimeout(ackTimer); ackTimer = null; }
                  await tcpSession.tcp.sendAck(ooo.size && sack.length ? sack : null, dynWin());
                } else if (!ackTimer) {
                  ackTimer = setTimeout(() => {
                    ackTimer = null;
                    if (!closed && unacked > 0) { unacked = 0; tcpSession.tcp.sendAck(null, dynWin()).catch(() => {}); }
                  }, 15);
                }
                if (ooo.size) armStall(); else if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; stallRetries = 0; }
              }
              if (m.flags & 0x01) {
                finSeq = (m.seq + d.length) >>> 0;
              }
              if (finSeq !== null && !ooo.size && tcpSession.tcp.ack === finSeq) {
                clearTimers();
                tcpSession.tcp.ack = (tcpSession.tcp.ack + 1) >>> 0;
                await tcpSession.tcp.sendAck();
                closeAll(); break;
              }
            }
          } catch { clearTimers(); closeAll(); }
        })();
      } catch { closeAll(); }
    };
    let initStarted = false;
    if (edBuf.length > 0) { initStarted = true; handleFirst(edBuf); }
    ws.addEventListener('message', async ev => {
      const d = new Uint8Array(ev.data);
      if (!initStarted) { initStarted = true; await handleFirst(d); }
      else if (dnsHandler) { try { await dnsHandler(d); } catch { closeAll(); } }
      else if (tcpSession) { try { await tcpSession.tcp.send(d); } catch { closeAll(); } }
      else pending.push(d);
    });
    ws.addEventListener('close', closeAll); ws.addEventListener('error', closeAll);
    return new Response(null, { status: 101, webSocket: client });
  }
};