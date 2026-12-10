import { getMedia } from './anilist.js';
import { providerFetch as fetch } from './network.js';
import { allowMediaUrl } from './media-proxy.js';
import { get as cacheGet, set as cacheSet, isFresh, SHOW_IDENTITY_TTL } from './smartcache.js';

const DOMAINS = ["https://anikoto.cz", "https://reanime.cz"];
const MAPPER = "https://mapper.nekostream.site/api/mal";
const ANIZIP = "https://api.ani.zip/mappings";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

// AES-256-CBC decryption keys (from megaplay e1-player.min.js)
const SOURCE_ENC_KEY = "i?LMTAx0Q6,:}50U";
const SOURCE_ENC_IV  = "W0;27ToaUpl_P%'c";

const LANG_MAP = { en: "en", english: "en", ja: "ja", japanese: "ja", fr: "fr", french: "fr", de: "de", german: "de", es: "es", spanish: "es", pt: "pt", portuguese: "pt" };
function normalize(s) { return (s || "").toLowerCase().replace(/[^a-z0-9]/g, ""); }

// ── AES-256-CBC Decryption (Web Crypto API – edge-safe) ──
function padKeyBytes(str, len) {
  const enc = new TextEncoder().encode(str);
  const buf = new Uint8Array(len);
  buf.set(enc.subarray(0, Math.min(len, enc.length)));
  return buf;
}

function base64urlToBytes(b64url) {
  let b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

let _cryptoKey = null;
async function getCryptoKey() {
  if (_cryptoKey) return _cryptoKey;
  const keyBytes = padKeyBytes(SOURCE_ENC_KEY, 32);
  _cryptoKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
  return _cryptoKey;
}

async function decryptEnc(encValue) {
  const cipherBytes = base64urlToBytes(encValue);
  const ivBytes = padKeyBytes(SOURCE_ENC_IV, 16);
  const key = await getCryptoKey();
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivBytes }, key, cipherBytes);
  const text = new TextDecoder().decode(decrypted);
  return JSON.parse(text);
}

// ── Smart Mirror Failover ──
async function mirrorFetch(path, headers = {}, options = {}) {
  for (const domain of DOMAINS) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeout || 10000);
    try {
      const signals = [controller.signal, options.signal].filter(Boolean);
      const signal = AbortSignal.any(signals);
      const res = await fetch(`${domain}${path}`, {
        headers: { "User-Agent": UA, Accept: "text/html,*/*", Referer: `${domain}/`, Origin: domain, ...headers },
        signal,
      });
      if (res.status === 403 || res.status === 404 || res.status >= 500) { await res.body?.cancel(); continue; }
      return { res, domain };
    } catch { continue; } finally { clearTimeout(timeout); }
  }
  throw new Error("All mirrors unavailable");
}

async function httpGet(path, extra = {}) {
  const { res } = await mirrorFetch(path, { Accept: "text/html,*/*", ...extra });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function getJSON(path, extra = {}) {
  const { res } = await mirrorFetch(path, { Accept: "application/json,*/*", ...extra });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function getExternalJSON(url, headers = {}) {
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json,*/*", ...headers } });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return res.json();
}

const MODIFIERS = ["ova", "movie", "special", "specials", "tales", "journal", "part", "season", "kanwa", "spin-off", "theatre"];
function scoreCandidate(cand, primaryEn, primaryRom, synonyms) {
  let score = 0;
  const cn = normalize(cand.name), cj = normalize(cand.jp), cs = normalize(cand.slug);
  const ne = normalize(primaryEn), nr = normalize(primaryRom);
  if (ne && cn === ne) score += 1000;
  if (nr && cn === nr) score += 900;
  if (nr && cj === nr) score += 800;
  const target = `${primaryEn || ""} ${primaryRom || ""} ${(synonyms || []).join(" ")}`.toLowerCase();
  for (const mod of MODIFIERS) { if ((cn.includes(mod) || cs.includes(mod)) && !target.includes(mod)) score -= 300; }
  for (const t of [primaryEn, primaryRom, ...(synonyms || [])]) {
    const nt = normalize(t); if (!nt || nt.length < 3) continue;
    if (cn === nt) score += 200; else if (cn.startsWith(nt) || nt.startsWith(cn)) score += 80; else if (cn.includes(nt) || nt.includes(cn)) score += 40;
    if (cj && cj === nt) score += 100;
  }
  score -= Math.abs(cn.length - (ne || nr || "").length) * 2;
  return score;
}

async function searchSite(query) {
  const html = await httpGet(`/filter?keyword=${encodeURIComponent(query)}`);
  const candidates = [];
  const re = /<a\s+class="name d-title"\s+href="[^"]*\/watch\/([^"/]+)(?:\/ep-\d+)?"[^>]*data-jp="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html)) !== null) candidates.push({ slug: m[1], name: m[3].replace(/<[^>]*>/g, "").trim(), jp: m[2].trim() });
  if (!candidates.length) {
    const rf = /<a\s+href="[^"]*\/watch\/([^"/]+)(?:\/ep-\d+)?"[^>]*>([\s\S]*?)<\/a>/g;
    while ((m = rf.exec(html)) !== null) candidates.push({ slug: m[1], name: m[1], jp: "" });
  }
  const seen = new Set();
  return candidates.filter(c => { if (seen.has(c.slug)) return false; seen.add(c.slug); return true; });
}

async function findShow(media) {
  const cacheKey = media.id ? `np:anikoto:${media.id}` : null;
  const cached = cacheKey ? cacheGet(cacheKey) : null;
  if (isFresh(cached)) return cached.data;
  const primaryEn = media.title?.english, primaryRom = media.title?.romaji;
  const synonyms = media.synonyms || [];
  const keywords = [...new Set([primaryEn, primaryRom, ...synonyms].filter(Boolean))];
  const allMap = new Map();
  const results = await Promise.all(keywords.slice(0, 5).map(k => searchSite(k).catch(() => [])));
  for (const c of results.flat()) allMap.set(c.slug, c);
  const candidates = Array.from(allMap.values());
  if (!candidates.length) throw new Error(`No results found for: ${primaryEn || primaryRom}`);
  const scored = candidates.map(c => ({ ...c, score: scoreCandidate(c, primaryEn, primaryRom, synonyms) })).sort((a, b) => b.score - a.score);
  const chosen = scored[0];
  const watchHtml = await httpGet(`/watch/${chosen.slug}`);
  const showIdMatch = watchHtml.match(/data-id="(\d+)"/);
  if (!showIdMatch) throw new Error(`Could not find show ID for slug: ${chosen.slug}`);
  const show = { slug: chosen.slug, showId: showIdMatch[1], title: chosen.name };
  if (cacheKey) cacheSet(cacheKey, show, SHOW_IDENTITY_TTL);
  return show;
}

function mapTrack(t, source) {
  const label = t.label ?? "";
  const langKey = label.toLowerCase().split(" ")[0];
  return { url: t.file, label: label || "English", srclang: LANG_MAP[langKey] ?? "en", default: t.default ?? false, source };
}

async function extractEmbedSource(embedUrl) {
  try {
    const res = await fetch(embedUrl, { headers: { "User-Agent": UA, Referer: `${DOMAINS[0]}/`, "Accept-Language": "en-US,en;q=0.9" } });
    if (!res.ok) return null;
    const pageHtml = await res.text();
    const m = pageHtml.match(/data-id="([^"]*)"/);
    if (!m?.[1]) return null;
    const fileId = m[1], origin = new URL(embedUrl).origin;
    // Extract the s parameter from the embed URL for getSources
    const sParam = new URL(embedUrl).searchParams.get('s');
    const srcUrl = `${origin}/stream/getSources?id=${fileId}&id=${fileId}${sParam ? '&s=' + encodeURIComponent(sParam) : ''}`;
    const r2 = await fetch(srcUrl, { headers: { "User-Agent": UA, Referer: `${origin}/`, "X-Requested-With": "XMLHttpRequest" } });
    if (!r2.ok) return null;
    return { fileId, data: await r2.json(), origin };
  } catch { return null; }
}

export async function getEpisodes(anilistId, ctx = {}) {
  const media = ctx.media || await getMedia(anilistId);
  if (!media) throw new Error(`Could not resolve media for AniList ID: ${anilistId}`);
  const [show, anizipRes] = await Promise.all([findShow(media), ctx.anizip ? Promise.resolve(ctx.anizip) : getExternalJSON(`${ANIZIP}?anilist_id=${anilistId}`).catch(() => null)]);
  const listJson = await getJSON(`/ajax/episode/list/${show.showId}`, { "X-Requested-With": "XMLHttpRequest" });
  const html = listJson.result || "";
  const sub = [], dub = [];
  let firstMal = media.idMal || null;
  const re = /<a\s+[^>]*data-id="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const tag = m[0], inner = m[2];
    const getAttr = a => { const x = tag.match(new RegExp(`data-${a}="([^"]*)"`)); return x ? x[1] : ""; };
    const numStr = getAttr("num"); if (!numStr) continue;
    const num = parseInt(numStr), hasSub = getAttr("sub") === "1", hasDub = getAttr("dub") === "1";
    if (!firstMal && getAttr("mal")) firstMal = parseInt(getAttr("mal"));
    const titleMatch = inner.match(/<span class="d-title"[^>]*>([\s\S]*?)<\/span>/);
    const epTitle = titleMatch ? titleMatch[1].replace(/<[^>]*>/g, "").trim() : `Episode ${num}`;
    const azEp = anizipRes?.episodes?.[String(num)] ?? {};
    const base = { number: num, title: epTitle || `Episode ${num}`, duration: null, filler: false, uncensored: false, description: azEp.overview || azEp.summary || null, image: azEp.image || null, airDate: azEp.airDate || azEp.airdate || null };
    if (hasSub) sub.push({ id: `watch/anikoto/${anilistId}/sub/anikoto-${num}`, ...base, audio: "sub" });
    if (hasDub) dub.push({ id: `watch/anikoto/${anilistId}/dub/anikoto-${num}`, ...base, audio: "dub" });
  }
  sub.sort((a, b) => a.number - b.number); dub.sort((a, b) => a.number - b.number);
  return { meta: { title: show.title, slug: show.slug, malId: firstMal, source: "anikoto" }, episodes: { sub, dub } };
}

async function handleWatch(anilistId, audio, epNum, ctx = {}) {
  if (audio !== "sub" && audio !== "dub") return jsonResponse({ error: "audio must be sub or dub" }, 400);
  const media = ctx.media || await getMedia(anilistId);
  if (!media) return jsonResponse({ error: `Could not resolve media for AniList ID: ${anilistId}` }, 400);
  const show = await findShow(media);
  const listJson = await getJSON(`/ajax/episode/list/${show.showId}`, { "X-Requested-With": "XMLHttpRequest" });
  const html = listJson.result || "";
  let targetEp = null;
  const re = /<a\s+[^>]*data-id="([^"]*)"[^>]*>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const tag = m[0];
    const getAttr = a => { const x = tag.match(new RegExp(`data-${a}="([^"]*)"`)); return x ? x[1] : ""; };
    if (parseInt(getAttr("num")) === epNum) { targetEp = { ids: getAttr("ids"), mal: getAttr("mal"), slug: getAttr("slug"), timestamp: getAttr("timestamp") }; break; }
  }
  if (!targetEp?.ids) return jsonResponse({ error: `Episode ${epNum} not found for show: ${show.title}` }, 404);
  const malIdNum = media.idMal || (targetEp.mal ? parseInt(targetEp.mal) : null);
  const [serverDataRes, mapperRes] = await Promise.allSettled([
    getJSON(`/ajax/server/list?servers=${encodeURIComponent(targetEp.ids)}`, { "X-Requested-With": "XMLHttpRequest" }),
    (targetEp.mal && targetEp.slug && targetEp.timestamp) ? getExternalJSON(`${MAPPER}/${targetEp.mal}/${targetEp.slug}/${targetEp.timestamp}`) : Promise.resolve(null)
  ]);
  const serverData = serverDataRes.status === "fulfilled" ? serverDataRes.value : null;
  const mapperData = mapperRes.status === "fulfilled" ? mapperRes.value : null;
  const serverHtml = serverData?.result || "";
  const serverItems = [], downloadItems = [];
  const typeRe = /<div class="type" data-type="([^"]+)">([\s\S]*?)<\/ul>\s*<\/div>/g;
  let typeM;
  while ((typeM = typeRe.exec(serverHtml)) !== null) {
    const typeName = typeM[1];
    for (const li of typeM[2].matchAll(/<li\s+([^>]*data-link-id[^>]*)>([\s\S]*?)<\/li>/g)) {
      const linkId = li[1].match(/data-link-id="([^"]+)"/)?.[1];
      const name = li[2].replace(/<[^>]+>/g, "").trim();
      if (!linkId) continue;
      if (typeName === "dl" || name.toLowerCase().includes("download") || name.toLowerCase().includes("kiwi")) downloadItems.push({ linkId, name });
      else if (typeName === audio) serverItems.push({ linkId, name });
    }
  }
  if (mapperData) for (const [sKey, sObj] of Object.entries(mapperData)) { if (sKey === "status") continue; const cleanName = sKey.replace(/[-_]+$/, "").trim(); if (sObj?.[audio]?.url) serverItems.push({ linkId: sObj[audio].url, name: cleanName }); }
  const streams = [], subtitles = [], downloads = [];
  const serverSeen = new Set(), subSeen = new Set(), dlSeen = new Set();
  for (const item of serverItems) {
    if (serverSeen.has(item.name)) continue; serverSeen.add(item.name);
    const resolved = item.linkId.startsWith("http") ? { result: { url: item.linkId } } : await getJSON(`/ajax/server?get=${encodeURIComponent(item.linkId)}`, { "X-Requested-With": "XMLHttpRequest" }).catch(() => null);
    const embedUrl = resolved?.result?.url; if (!embedUrl) continue;
    let serverIntro = { start: 0, end: 0 }, serverOutro = { start: 0, end: 0 };
    if (resolved?.result?.skip_data?.intro?.length === 2) { const [s, e] = resolved.result.skip_data.intro; if (s || e) serverIntro = { start: Number(s) || 0, end: Number(e) || 0 }; }
    if (resolved?.result?.skip_data?.outro?.length === 2) { const [s, e] = resolved.result.skip_data.outro; if (s || e) serverOutro = { start: Number(s) || 0, end: Number(e) || 0 }; }
    let hlsUrl = null;
    if (embedUrl.includes("#aHR0c")) { const b64 = embedUrl.split("#")[1]; try { const d = atob(b64); if (d.includes(".m3u8")) hlsUrl = d; } catch {} }
    const extracted = ctx.fast && hlsUrl ? null : await extractEmbedSource(embedUrl);
    const itemSubs = [];

    // Process tracks and skip times from extracted data regardless of enc vs sources.file
    if (extracted?.data) {
      for (const t of extracted.data.tracks ?? []) {
        if (t?.file) allowMediaUrl(t.file);
        const mapped = mapTrack(t, item.name);
        itemSubs.push(mapped);
        if (!subSeen.has(mapped.url)) { subSeen.add(mapped.url); subtitles.push(mapped); }
      }
      if (extracted.data.intro?.start || extracted.data.intro?.end) serverIntro = { start: Number(extracted.data.intro.start) || 0, end: Number(extracted.data.intro.end) || 0 };
      if (extracted.data.outro?.start || extracted.data.outro?.end) serverOutro = { start: Number(extracted.data.outro.start) || 0, end: Number(extracted.data.outro.end) || 0 };

      // Handle encrypted sources (enc field) — AES-256-CBC decryption
      if (extracted.data.enc) {
        try {
          const decrypted = await decryptEnc(extracted.data.enc);
          if (decrypted?.file) hlsUrl = decrypted.file;
        } catch { /* decryption failed, fall through */ }
      }
      // Fallback: plain sources.file
      if (!hlsUrl && extracted.data.sources?.file) {
        hlsUrl = extracted.data.sources.file;
      }
    }

    if (hlsUrl) {
      allowMediaUrl(hlsUrl);
      const obj = { url: hlsUrl, type: "hls", server: item.name, embedUrl, referer: extracted?.origin ? `${extracted.origin}/` : `${new URL(embedUrl).origin}/`, subtitles: itemSubs, priority: 5, isActive: streams.length === 0 };
      if (serverIntro.start || serverIntro.end) obj.intro = serverIntro;
      if (serverOutro.start || serverOutro.end) obj.outro = serverOutro;
      streams.push(obj); if (ctx.fast) break;
    } else {
      const obj = { url: embedUrl, type: "embed", server: item.name, referer: `${new URL(embedUrl).origin}/`, priority: 4, isActive: streams.length === 0 };
      if (serverIntro.start || serverIntro.end) obj.intro = serverIntro;
      if (serverOutro.start || serverOutro.end) obj.outro = serverOutro;
      streams.push(obj);
    }
  }
  for (const dl of ctx.fast ? [] : downloadItems) {
    let dlUrl = dl.url;
    if (!dlUrl && dl.linkId) { const r = await getJSON(`/ajax/server?get=${encodeURIComponent(dl.linkId)}`, { "X-Requested-With": "XMLHttpRequest" }).catch(() => null); dlUrl = r?.result?.url; }
    if (dlUrl && !dlSeen.has(dlUrl)) { dlSeen.add(dlUrl); downloads.push({ url: dlUrl, label: dl.name }); }
  }
  return jsonResponse({ anilistId: parseInt(anilistId), malId: malIdNum, episode: epNum, audio, streams, subtitles, downloads, headers: { "User-Agent": UA, "Referer": streams[0]?.referer || `${DOMAINS[0]}/` } });
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), { status, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } });
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,OPTIONS", "Access-Control-Allow-Headers": "*" } });
    try {
      let m = path.match(/^\/watch\/anikoto\/(\d+)\/(sub|dub)\/anikoto-(\d+)\/?$/);
      if (m) return await handleWatch(m[1], m[2], parseInt(m[3]), { fast: url.searchParams.get('fast') === 'true' });
      m = path.match(/^\/episodes\/anikoto\/(\d+)\/?$/);
      if (m) return jsonResponse(await getEpisodes(parseInt(m[1])));
      return jsonResponse({ error: "Not found" }, 404);
    } catch { return jsonResponse({ error: 'Provider request failed' }, 502); }
  }
};
