/* クラウド同期（Googleアカウントでログインし、Googleドライブの「アプリ専用領域」に保存する）
   ・保存先は Googleドライブの appDataFolder（このアプリ専用の非表示フォルダ）。ドライブの画面にも出ず、本人以外は見られない
   ・サーバーは使わない。Googleのログイン状態を使ってアクセス用の鍵（1時間有効）を受け取り、切れたら画面の操作なしで受け取り直す
   ・レシピ・カテゴリ・献立は1件ずつファイルにする（写真も含む）。更新時刻を比べて新しいほうを採用する
   ・削除は「削除済み」の記録（中身つき）として残す。ドライブ側にないことを理由に端末のデータを消すことはしない
   ・開くたび／戻ってくるたび／15秒ごとに、ドライブの一覧と照らし合わせて、違うものだけ取り寄せる
   ・変更はすぐ送信。送れなかったものは「未送信」として残し、つながったら自動で送り直す（失敗したら間隔をあけて自動で再接続）
   ・以前の「合言葉＋Supabase」方式のデータは、この端末に合言葉が保存されていれば、ログイン時に自動で取り込む（Supabase 側は変更しない）
   ・RecipeDB の put / remove / setMeta を包むので、既存の保存処理はそのまま同期される */
(function () {
  const G = window.RN_GOOGLE || {};
  const AUTH_URL = G.authUrl || 'https://accounts.google.com/o/oauth2/v2/auth';
  const API = (G.apiBase || 'https://www.googleapis.com').replace(/\/+$/, '');
  const USERINFO_URL = G.userinfoUrl || 'https://openidconnect.googleapis.com/v1/userinfo';
  const SCOPE = 'https://www.googleapis.com/auth/drive.appdata openid email profile';
  const SYNCED_META = new Set(['categories']);
  const RETRY_STEPS = [2000, 5000, 15000, 30000, 60000];
  const POLL_MS = 15000;
  const LS_TOKEN = 'rn-google-token';     // { token, exp }
  const LS_PENDING = 'rn-google-pending'; // Googleへ移る前の状態 { state, silent, back, at }
  const LS_SILENT = 'rn-google-silent-at';
  const raw = {
    put: RecipeDB.put, remove: RecipeDB.remove, get: RecipeDB.get, all: RecipeDB.all, keys: RecipeDB.keys,
    getMeta: RecipeDB.getMeta, setMeta: RecipeDB.setMeta,
  };

  let account = null;      // { sub, email, name } 前回ログインしたアカウント（オフラインでも覚えておく）
  let authError = '';
  let needLogin = false;   // Googleのログインが切れていて、もう一度ボタンを押す必要がある
  let stamps = {};   // 'kind:id' -> 端末内の写しの更新時刻（ドライブと同じなら最新）
  let outbox = {};   // 'kind:id' -> まだドライブへ送れていない変更の時刻
  let tombs = {};    // 削除されたレシピID -> 料理名
  let trash = {};    // 削除されたレシピID -> 削除前の中身（ドライブに「削除済み」として中身ごと残すため）
  let remote = {};   // 'kind:id' -> { fileId, ts, deleted, kind, id } 直近のドライブの一覧
  let loaded = false;
  let applying = false;
  let pushTimer = null, refreshTimer = null, pollTimer = null, retryTimer = null;
  let retryCount = 0;
  let busy = null;
  let again = false;
  let lastSync = 0;
  let lastError = '';
  let cloudCount = null;
  let redirectGuard = () => true;
  const listeners = [];
  const authListeners = [];

  const signedIn = () => !!account;
  const lsGet = k => { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } };
  const lsSet = (k, v) => { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 保存できない環境 */ } };
  const redirectUri = () => `${location.origin}${location.pathname.replace(/index\.html$/, '')}`;

  class AuthNeeded extends Error {}

  /* ---------- Googleログイン ---------- */
  function tokenValid(marginMs = 60000) {
    const t = lsGet(LS_TOKEN);
    return !!(t && t.token && t.exp - marginMs > Date.now());
  }
  function goToGoogle({ silent }) {
    const state = Math.random().toString(36).slice(2) + Date.now().toString(36);
    lsSet(LS_PENDING, { state, silent: !!silent, back: /access_token|error=/.test(location.hash) ? '#/list' : (location.hash || '#/list'), at: Date.now() });
    const p = new URLSearchParams({
      client_id: G.clientId, redirect_uri: redirectUri(), response_type: 'token', scope: SCOPE,
      include_granted_scopes: 'true', state,
    });
    if (silent) p.set('prompt', 'none');
    else if (!account) p.set('prompt', 'select_account');
    if (account && account.email) p.set('login_hint', account.email);
    location.assign(`${AUTH_URL}?${p}`);
  }
  // 鍵が切れていたら、画面の操作なしで受け取り直す（Googleにログインしたままなら一瞬で戻ってくる）
  function silentRefresh() {
    if (!account || !G.clientId || !navigator.onLine) return false;
    const last = lsGet(LS_SILENT) || 0;
    if (Date.now() - last < 60000) return false;   // 失敗が続くときに行ったり来たりしない
    lsSet(LS_SILENT, Date.now());
    goToGoogle({ silent: true });
    return true;
  }

  // Googleから戻ってきたときの処理（#access_token=... または #error=...）
  function readRedirect() {
    const h = location.hash.replace(/^#\/?/, '');
    if (!/(^|&)(access_token|error)=/.test(h)) return null;
    const q = new URLSearchParams(h);
    const pending = lsGet(LS_PENDING) || {};
    lsSet(LS_PENDING, null);
    history.replaceState(null, '', `${location.pathname}${location.search}${pending.back || '#/list'}`);
    if (!pending.state || q.get('state') !== pending.state) return { error: 'state' };
    if (q.get('error')) return { error: q.get('error'), silent: pending.silent };
    return { token: q.get('access_token'), expiresIn: Number(q.get('expires_in')) || 3600, silent: pending.silent };
  }

  async function fetchUser(token) {
    const res = await fetch(USERINFO_URL, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
    if (!res.ok) throw new Error('アカウント情報を読み取れませんでした');
    const u = await res.json();
    return { sub: String(u.sub), email: u.email || '', name: u.name || '' };
  }

  async function setAccount(acc) {
    const changed = (account && account.sub) !== (acc && acc.sub);
    account = acc;
    await raw.setMeta('google-account', acc || null);
    if (changed) authListeners.forEach(fn => { try { fn(account); } catch (e) { console.error(e); } });
  }

  /* ---------- Googleドライブ ---------- */
  async function api(path, opts = {}, retried) {
    if (!tokenValid(30000)) throw new AuthNeeded('ログインの更新が必要です');
    const { token } = lsGet(LS_TOKEN);
    let res;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 45000) : null;
    try {
      res = await fetch(`${API}${path}`, { ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${token}` }, cache: 'no-store', signal: ctrl ? ctrl.signal : undefined });
    } catch (e) {
      throw new Error('ネットワークにつながりません');
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (res.status === 401) { lsSet(LS_TOKEN, null); throw new AuthNeeded('ログインの更新が必要です'); }
    const text403 = res.status === 403 ? await res.clone().text() : '';
    if ((res.status === 429 || res.status >= 500 || /rateLimit|userRateLimit/i.test(text403)) && !retried) {
      await new Promise(r => setTimeout(r, 1500 + Math.random() * 1000));
      return api(path, opts, true);
    }
    if (res.status === 403) {
      if (/has not been used|is disabled|accessNotConfigured/i.test(text403)) throw new Error('Google Drive API が有効になっていません');
      if (/insufficient|scope/i.test(text403)) { lsSet(LS_TOKEN, null); throw new AuthNeeded('ドライブへの保存を許可してください'); }
      throw new Error('Googleドライブに保存できませんでした（403）');
    }
    if (!res.ok) throw new Error(`Googleドライブとやりとりできませんでした（${res.status}）`);
    return res;
  }

  const fileName = (kind, id) => `${kind}__${encodeURIComponent(id)}.json`;
  function parseName(name) {
    const m = /^(recipe|meta|plan)__(.+)\.json$/.exec(name || '');
    if (!m) return null;
    try { return { kind: m[1], id: decodeURIComponent(m[2]) }; } catch (e) { return null; }
  }

  // ドライブの一覧（中身なし・軽い）
  async function listRemote() {
    const map = {};
    let pageToken = '';
    do {
      const q = new URLSearchParams({ spaces: 'appDataFolder', pageSize: '1000', q: 'trashed = false', fields: 'nextPageToken,files(id,name,appProperties)' });
      if (pageToken) q.set('pageToken', pageToken);
      const json = await (await api(`/drive/v3/files?${q}`)).json();
      for (const f of json.files || []) {
        const k = parseName(f.name);
        if (!k) continue;
        const ap = f.appProperties || {};
        const ts = Number(ap.u) || 0;
        const key = `${k.kind}:${k.id}`;
        // 2台で同時に新しく作ったときなどに同じ名前が2つあれば、新しいほうを使う（古いほうも消さずに残る）
        if (!map[key] || ts > map[key].ts) map[key] = { fileId: f.id, ts, deleted: ap.d === '1', kind: k.kind, id: k.id };
      }
      pageToken = json.nextPageToken || '';
    } while (pageToken);
    return map;
  }

  async function download(r) {
    const json = await (await api(`/drive/v3/files/${encodeURIComponent(r.fileId)}?alt=media`)).json();
    return { kind: r.kind, id: r.id, data: json.data, deleted: !!json.deleted, updated_at: Number(json.updated_at) || r.ts };
  }

  async function upload(item, fileId) {
    const boundary = `rn${Math.random().toString(36).slice(2)}`;
    const meta = { appProperties: { u: String(item.updated_at), d: item.deleted ? '1' : '0' } };
    if (!fileId) { meta.name = fileName(item.kind, item.id); meta.parents = ['appDataFolder']; meta.mimeType = 'application/json'; }
    const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`
      + `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(item)}\r\n--${boundary}--`;
    const path = fileId ? `/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=multipart&fields=id` : '/upload/drive/v3/files?uploadType=multipart&fields=id';
    const json = await (await api(path, { method: fileId ? 'PATCH' : 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body })).json();
    return json.id;
  }

  // いくつかずつ並行して処理する。途中で失敗しても、できた分は記録する
  async function pool(list, n, fn) {
    let i = 0;
    const errors = [];
    await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => {
      while (i < list.length) { const x = list[i++]; try { await fn(x); } catch (e) { errors.push(e); } }
    }));
    if (errors.length) throw errors.find(e => e instanceof AuthNeeded) || errors[0];
  }

  /* ---------- 端末内の記録 ---------- */
  async function load() {
    if (loaded) return;
    stamps = (await raw.getMeta('sync-stamps')) || {};
    outbox = (await raw.getMeta('sync-outbox')) || {};
    tombs = (await raw.getMeta('sync-tombs')) || {};
    trash = (await raw.getMeta('sync-trash')) || {};
    lastSync = (await raw.getMeta('drive-sync-last')) || 0;
    loaded = true;
  }
  const saveState = () => Promise.all([
    raw.setMeta('sync-stamps', stamps), raw.setMeta('sync-outbox', outbox), raw.setMeta('sync-tombs', tombs), raw.setMeta('sync-trash', trash),
  ]);

  async function mark(kind, id, ts) {
    await load();
    const key = `${kind}:${id}`;
    const t = ts || Math.max(Date.now(), (stamps[key] || 0) + 1, ((remote[key] || {}).ts || 0) + 1);
    stamps[key] = t;
    outbox[key] = t;
    await saveState();
    schedulePush();
  }

  /* ---------- 献立（端末内は meta 'plans' に { 日付: { items } } で保存） ---------- */
  async function getPlans() { return (await raw.getMeta('plans')) || {}; }
  async function writePlan(date, items) {
    const plans = await getPlans();
    if (items && items.length) plans[date] = { items };
    else delete plans[date];
    await raw.setMeta('plans', plans);
  }

  /* ---------- RecipeDB を包む ---------- */
  // opts.imported：同梱レシピ・サンプルの取り込み。ドライブに同じもの（や削除済みの記録）があればドライブを優先する
  RecipeDB.put = async (recipe, opts = {}) => {
    await raw.put(recipe);
    if (!applying) {
      await load();
      if (!opts.imported) { delete tombs[recipe.id]; delete trash[recipe.id]; }
      await mark('recipe', recipe.id, opts.imported ? 1 : undefined);
    }
  };
  RecipeDB.remove = async id => {
    const old = applying ? null : await raw.get(id);
    await raw.remove(id);
    if (!applying) {
      await load();
      tombs[id] = (old && old.title) || '?';
      if (old) trash[id] = old;
      await mark('recipe', id);
    }
  };
  RecipeDB.setMeta = async (k, v) => {
    await raw.setMeta(k, v);
    if (!applying && SYNCED_META.has(k)) await mark('meta', k);
  };
  RecipeDB.getPlans = getPlans;
  RecipeDB.setPlan = async (date, items) => {
    await writePlan(date, items);
    await mark('plan', date);
  };
  RecipeDB.isDeleted = id => !!tombs[id];

  /* ---------- 送信 ---------- */
  async function buildItem(key, ts) {
    const i = key.indexOf(':');
    const kind = key.slice(0, i), id = key.slice(i + 1);
    if (kind === 'recipe') {
      const rec = await raw.get(id);
      if (rec) return { kind, id, data: rec, deleted: false, updated_at: ts };
      // 削除済みでも中身は残しておく（間違えて消したときに取り戻せるように）
      return { kind, id, data: trash[id] || { title: tombs[id] || '' }, deleted: true, updated_at: ts };
    }
    let data = null;
    if (kind === 'meta') { const v = await raw.getMeta(id); data = v === undefined || v === null ? null : { value: v }; }
    else if (kind === 'plan') { const p = (await getPlans())[id]; data = p && p.items && p.items.length ? { items: p.items } : null; }
    return { kind, id, data, deleted: data === null, updated_at: ts };
  }

  async function push() {
    const keys = Object.keys(outbox);
    if (!keys.length) return 0;
    let sent = 0;
    try {
      await pool(keys, 4, async key => {
        const ts = outbox[key];
        const r = remote[key];
        if (r && r.ts >= ts) {   // ドライブのほうが新しい（ほかの端末が後から変更した）→ 送らずにドライブ側を取り込む
          if (r.ts > ts) await applyRow(await download(r));
          else if (outbox[key] === ts) delete outbox[key];
          return;
        }
        const item = await buildItem(key, ts);
        const fileId = await upload(item, r && r.fileId);
        remote[key] = { fileId, ts, deleted: item.deleted, kind: item.kind, id: item.id };
        if (outbox[key] === ts) delete outbox[key];
        sent++;
      });
    } finally {
      await saveState();
    }
    return sent;
  }

  /* ---------- 受信（ドライブの1件を端末内へ反映） ---------- */
  async function applyRow(row) {
    const key = `${row.kind}:${row.id}`;
    const ts = Number(row.updated_at) || 0;
    if (outbox[key] && outbox[key] > ts) return false;   // こちらの未送信の変更のほうが新しい
    applying = true;
    try {
      if (row.kind === 'recipe') {
        if (row.deleted || !row.data) {
          const old = await raw.get(row.id);
          await raw.remove(row.id);
          tombs[row.id] = (row.data && row.data.title) || (old && old.title) || '?';
        } else { await raw.put({ ...row.data, id: row.id }); delete tombs[row.id]; delete trash[row.id]; }
      } else if (row.kind === 'meta') {
        if (!row.deleted && row.data && SYNCED_META.has(row.id)) await raw.setMeta(row.id, row.data.value);
      } else if (row.kind === 'plan') {
        await writePlan(row.id, row.deleted || !row.data ? [] : row.data.items || []);
      }
    } finally {
      applying = false;
    }
    stamps[key] = ts;
    if (outbox[key] && outbox[key] <= ts) delete outbox[key];
    return true;
  }

  /* ---------- 照合：ドライブの最新を端末内へ ---------- */
  async function refresh() {
    remote = await listRemote();
    const localRecipes = new Set(await raw.keys());
    const localPlans = await getPlans();
    const need = [];
    for (const [key, r] of Object.entries(remote)) {
      if (outbox[key] && outbox[key] > r.ts) continue;
      const missing = r.kind === 'recipe' ? (!r.deleted) !== localRecipes.has(r.id)
        : r.kind === 'plan' ? (!r.deleted) !== !!localPlans[r.id] : false;
      if ((stamps[key] || 0) !== r.ts || missing) need.push(r);
    }
    let changed = 0;
    try {
      await pool(need, 6, async r => { if (await applyRow(await download(r))) changed++; });
    } finally {
      await saveState();
    }
    // ドライブにないものは、消さずに送り直す（ドライブ側のデータが失われていても端末から元に戻る）
    for (const id of await raw.keys()) {
      const key = `recipe:${id}`;
      if (!remote[key] && !outbox[key]) outbox[key] = stamps[key] = Math.max(stamps[key] || 0, 1);
    }
    for (const d of Object.keys(await getPlans())) {
      const key = `plan:${d}`;
      if (!remote[key] && !outbox[key]) outbox[key] = stamps[key] = Math.max(stamps[key] || 0, 1);
    }
    if (!remote['meta:categories'] && !outbox['meta:categories'] && Array.isArray(await raw.getMeta('categories'))) {
      outbox['meta:categories'] = stamps['meta:categories'] = Date.now();
    }
    await saveState();
    const vals = Object.values(remote);
    cloudCount = { recipes: vals.filter(r => r.kind === 'recipe' && !r.deleted).length, plans: vals.filter(r => r.kind === 'plan' && !r.deleted).length };
    return changed;
  }

  /* ---------- 以前の「合言葉＋Supabase」方式のデータの取り込み ---------- */
  async function legacyConfig() {
    const c = lsGet('rn-cloud') || {};
    if (c.url && c.key && c.secret) return c;
    const m = await raw.getMeta('cloud-config');
    return m && m.url && m.key && m.secret ? m : null;
  }
  async function legacyPull(c) {
    const rows = [];
    let since = 0;
    for (;;) {
      const headers = { 'Content-Type': 'application/json', apikey: c.key };
      if (/^eyJ/.test(c.key)) headers.Authorization = `Bearer ${c.key}`;
      let res;
      try {
        res = await fetch(`${c.url}/rest/v1/rpc/rn_pull`, { method: 'POST', headers, body: JSON.stringify({ p_secret: c.secret, p_since: since, p_limit: 200 }), cache: 'no-store' });
      } catch (e) { throw new Error('以前のクラウド（Supabase）につながりません'); }
      const text = await res.text();
      if (!res.ok) throw new Error(/invalid secret/.test(text) ? '以前の合言葉が違います' : `以前のクラウド（Supabase）から読み取れませんでした（${res.status}）`);
      const batch = JSON.parse(text || '[]');
      rows.push(...batch);
      if (batch.length < 200) break;
      since = Math.max(since, ...batch.map(r => Number(r.rev) || 0));
    }
    return rows;
  }
  // 以前のクラウドの各項目を端末内の項目と比べ、新しいほうを端末内に入れる。入れた項目の { key: 時刻 } を返す
  async function mergeLegacyRows(rows, known) {
    const applied = {};
    for (const row of rows) {
      const key = `${row.kind}:${row.id}`;
      const ts = Number(row.updated_at) || 0;
      let localTs = known[key] || 0;
      if (row.kind === 'recipe' && !localTs) {
        const r = await raw.get(row.id);
        if (r) localTs = Number(r.updatedAt) > Number(r.createdAt) ? Number(r.updatedAt) : 1;
      }
      if (localTs >= ts) continue;
      applying = true;
      try {
        if (row.kind === 'recipe') {
          if (row.deleted || !row.data) {
            const old = await raw.get(row.id);
            await raw.remove(row.id);
            tombs[row.id] = (row.data && row.data.title) || (old && old.title) || '?';
            if (old) trash[row.id] = old;
          } else { await raw.put({ ...row.data, id: row.id }); delete tombs[row.id]; delete trash[row.id]; }
        } else if (row.kind === 'meta') {
          if (!row.deleted && row.data && SYNCED_META.has(row.id)) await raw.setMeta(row.id, row.data.value);
        } else if (row.kind === 'plan') {
          await writePlan(row.id, row.deleted || !row.data ? [] : row.data.items || []);
        }
      } finally { applying = false; }
      applied[key] = ts;
    }
    return applied;
  }

  /* ---------- この端末を初めてこのアカウントにつなぐとき（端末内のデータの移行） ---------- */
  const norm = t => String(t || '').replace(/[\s　]/g, '');
  const sameContent = (a, b) => JSON.stringify([a.ingredients || [], a.steps || []]) === JSON.stringify([b.ingredients || [], b.steps || []]);

  async function join() {
    // 念のため、つなぐ前の端末内のデータを丸ごと控えておく（最初の1回だけ）
    const before = await raw.all();
    if (before.length && !(await raw.getMeta('backup-before-drive'))) {
      await raw.setMeta('backup-before-drive', { at: Date.now(), recipes: before, categories: (await raw.getMeta('categories')) || null, plans: await getPlans() });
    }
    // 端末内の各項目の「新しさ」：以前の方式の未送信の変更 → 以前の同期の記録
    const known = { ...stamps, ...outbox };
    // 以前のクラウド（Supabase）のデータを取り込む（この端末に合言葉が保存されていれば・1回だけ）
    const lc = await legacyConfig();
    if (lc && !(await raw.getMeta('legacy-imported'))) {
      try {
        const rows = await legacyPull(lc);
        Object.assign(known, await mergeLegacyRows(rows, known));
        await raw.setMeta('legacy-imported', { at: Date.now(), rows: rows.length });
      } catch (e) {
        console.warn('legacy import', e);
        await raw.setMeta('legacy-import-error', { at: Date.now(), message: e.message });
      }
    }

    const local = await raw.all();
    const localCats = await raw.getMeta('categories');
    const localPlans = await getPlans();
    outbox = {}; stamps = {};
    // 記録がなければ：編集していれば更新時刻、取り込んだだけなら 1（ドライブに同じものがあればドライブ優先）
    for (const r of local) {
      const key = `recipe:${r.id}`;
      const edited = Number(r.updatedAt) > Number(r.createdAt);
      outbox[key] = stamps[key] = known[key] || (edited ? Number(r.updatedAt) : 1);
    }
    for (const id of Object.keys(tombs)) {   // この端末（や以前のクラウド）で削除したもの
      const key = `recipe:${id}`;
      if (!outbox[key] && known[key]) outbox[key] = stamps[key] = known[key];
    }
    for (const d of Object.keys(localPlans)) outbox[`plan:${d}`] = stamps[`plan:${d}`] = known[`plan:${d}`] || 1;
    if (Array.isArray(localCats)) outbox['meta:categories'] = stamps['meta:categories'] = known['meta:categories'] || 1;

    // ドライブにすでにあるもの（ほかの端末が先にログインしていた場合）と合わせる
    remote = await listRemote();
    const cloud = Object.values(remote);
    const cloudRecipes = [];
    const deletedTitles = new Set();
    await pool(cloud.filter(r => r.kind === 'recipe' && !local.some(l => l.id === r.id)), 6, async r => {
      const row = await download(r);
      if (r.deleted) { if (row.data && row.data.title) deletedTitles.add(norm(row.data.title)); } else cloudRecipes.push(row.data || {});
    });
    for (const c of cloudRecipes) deletedTitles.delete(norm(c.title));
    // IDが違うだけの同じ料理（初期サンプルなど、編集していないもの）は1つにまとめる（ドライブ側を残す）
    // 名前が同じでも、編集した中身の違う料理は消さずに両方残す
    for (const r of local) {
      const key = `recipe:${r.id}`;
      if (remote[key]) continue;   // 同じIDは、このあと新しいほうを採用する
      const edited = outbox[key] > 1;
      // ほかの端末で削除した初期サンプル（IDだけ違う同じ料理）も、編集していなければ復活させない
      const deletedElsewhere = !edited && deletedTitles.has(norm(r.title));
      if (!deletedElsewhere && !cloudRecipes.some(c => norm(c.title) === norm(r.title) && (!edited || sameContent(c, r)))) continue;
      applying = true;
      try { await raw.remove(r.id); } finally { applying = false; }
      delete outbox[key]; delete stamps[key];
    }
    // カテゴリはドライブの並び順に、こちらにしかないものを後ろに足す
    const rc = remote['meta:categories'];
    if (rc && !rc.deleted && Array.isArray(localCats)) {
      const row = await download(rc);
      const cloudCats = (row.data && row.data.value) || [];
      const extra = localCats.filter(c => !cloudCats.includes(c));
      applying = true;
      try { await raw.setMeta('categories', cloudCats.concat(extra)); } finally { applying = false; }
      if (extra.length) outbox['meta:categories'] = stamps['meta:categories'] = Math.max(Date.now(), rc.ts + 1);
      else { delete outbox['meta:categories']; stamps['meta:categories'] = rc.ts; }
    }
    // 献立は同じ日付なら両方の料理を合わせる
    for (const d of Object.keys(localPlans)) {
      const rp = remote[`plan:${d}`];
      if (!rp || rp.deleted) continue;
      const row = await download(rp);
      const cloudItems = (row.data && row.data.items) || [];
      const have = new Set(cloudItems.map(x => x.recipeId));
      const extra = (localPlans[d].items || []).filter(x => !have.has(x.recipeId));
      await writePlan(d, cloudItems.concat(extra));
      if (extra.length) outbox[`plan:${d}`] = stamps[`plan:${d}`] = Math.max(Date.now(), rp.ts + 1);
      else { delete outbox[`plan:${d}`]; stamps[`plan:${d}`] = rp.ts; }
    }
    await saveState();
    await push();          // 端末のほうが新しいものを送り、ドライブのほうが新しいものは取り込む
    await refresh();       // ドライブにしかないものを取り込む
    if (Object.keys(outbox).length) await push();
    await raw.setMeta('sync-joined', `google:${account.sub}`);
  }

  // この端末に、別のアカウントで使っていたデータが入っているとき
  async function switchAccount() {
    if (Object.keys(outbox).length) throw new Error('前のアカウントの未送信の変更があります。前のアカウントでログインし直して送信してから切り替えてください');
    applying = true;
    try {
      for (const id of await raw.keys()) await raw.remove(id);
      await raw.setMeta('plans', {});
    } finally { applying = false; }
    stamps = {}; tombs = {}; trash = {}; remote = {};
    await saveState();
    await raw.setMeta('sync-joined', null);
    await raw.setMeta('legacy-imported', { at: Date.now(), skipped: 'account switch' });
    await raw.setMeta('seeded', true);
  }

  /* ---------- 同期の実行 ---------- */
  function emit(info) { listeners.forEach(fn => { try { fn(info); } catch (e) { console.error(e); } }); }

  async function syncNow() {
    if (!signedIn() || !G.clientId) return { changed: 0 };
    if (busy) { again = true; return busy; }
    busy = (async () => {
      await load();
      let changed = 0;
      try {
        do {
          again = false;
          const joined = await raw.getMeta('sync-joined');
          if (joined !== `google:${account.sub}`) {
            if (typeof joined === 'string' && joined.startsWith('google:')) await switchAccount();
            await join();
            changed++;
          }
          if (Object.keys(outbox).length) { remote = await listRemote(); await push(); }
          changed += await refresh();
          if (Object.keys(outbox).length) await push();
        } while (again);
        lastSync = Date.now();
        lastError = '';
        needLogin = false;
        retryCount = 0;
        clearTimeout(retryTimer);
        await raw.setMeta('drive-sync-last', lastSync);
      } catch (e) {
        if (e instanceof AuthNeeded) {
          lastError = '';
          // 画面を切り替えても大丈夫なときは、そのままGoogleで鍵を受け取り直す。だめなら次に開いたとき（または「再ログイン」を押したとき）
          if (!(redirectGuard() && silentRefresh())) needLogin = true;
        } else {
          lastError = e.message || String(e);
          scheduleRetry();
        }
        throw e;
      } finally {
        emit({ changed, error: lastError });
      }
      return { changed };
    })();
    try { return await busy; } finally { busy = null; }
  }

  function scheduleRetry() {
    clearTimeout(retryTimer);
    if (!signedIn()) return;
    const ms = RETRY_STEPS[Math.min(retryCount, RETRY_STEPS.length - 1)];
    retryCount++;
    retryTimer = setTimeout(() => { syncNow().catch(() => {}); }, ms);
  }
  function schedulePush() {
    if (!signedIn()) { emit({ changed: 0 }); return; }
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => { syncNow().catch(() => {}); }, 300);
  }
  function scheduleRefresh(ms) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { syncNow().catch(() => {}); }, ms);
  }
  function startPolling() {
    clearInterval(pollTimer);
    if (!signedIn()) return;
    pollTimer = setInterval(() => { if (document.visibilityState === 'visible') syncNow().catch(() => {}); }, POLL_MS);
  }
  // 開き直したとき・ほかのアプリから戻ってきたとき・ネットが戻ったときは、すぐ最新を取りに行く
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !signedIn()) return;
    if (!tokenValid(5 * 60000) && redirectGuard() && silentRefresh()) return;
    syncNow().catch(() => {});
  });
  window.addEventListener('focus', () => { if (signedIn()) scheduleRefresh(100); });
  window.addEventListener('pageshow', e => { if (e.persisted && signedIn()) scheduleRefresh(100); });
  window.addEventListener('online', () => { if (signedIn()) { retryCount = 0; syncNow().catch(() => {}); } });

  /* ---------- 起動 ---------- */
  // 戻り値：'redirect'（Googleへ移動中なので何もしない）／'ok'
  async function init() {
    await load();
    account = (await raw.getMeta('google-account')) || null;
    if (!G.clientId) { authError = 'Googleログインの設定（クライアントID）がまだありません'; return 'ok'; }
    const back = readRedirect();
    if (back && back.token) {
      lsSet(LS_TOKEN, { token: back.token, exp: Date.now() + back.expiresIn * 1000 });
      lsSet(LS_SILENT, null);
      try {
        const u = await fetchUser(back.token);
        if (!account || account.sub !== u.sub || account.email !== u.email) await setAccount(u);
        authError = '';
      } catch (e) {
        if (!account) { authError = e.message; lsSet(LS_TOKEN, null); }
      }
    } else if (back && back.error) {
      if (back.silent) needLogin = true;   // Googleのログインが切れている → 「再ログイン」を押してもらう（端末内のデータは表示する）
      else if (back.error !== 'access_denied') authError = `ログインできませんでした（${back.error}）`;
    } else if (account && !tokenValid(5 * 60000) && silentRefresh()) {
      return 'redirect';
    }
    if (signedIn()) startPolling();
    return 'ok';
  }

  async function signIn() {
    if (!G.clientId) throw new Error('Googleログインの設定（クライアントID）がまだありません');
    lsSet(LS_SILENT, null);
    goToGoogle({ silent: false });
  }

  async function signOut() {
    clearInterval(pollTimer);
    clearTimeout(retryTimer);
    if (Object.keys(outbox).length) { try { await syncNow(); } catch (e) { /* 次にログインしたとき送る */ } }
    lsSet(LS_TOKEN, null);
    authError = '';
    needLogin = false;
    await setAccount(null);   // 端末内のレシピの写しと未送信の変更は残す（同じアカウントで再ログインすれば続きから送る）
  }

  window.CloudSync = {
    signedIn,
    configured: signedIn,
    account: () => account,
    authError: () => authError,
    needLogin: () => needLogin,
    status: () => ({ lastSync, lastError, pending: Object.keys(outbox).length, cloud: cloudCount, needLogin }),
    hasLegacy: async () => !!(await legacyConfig()),
    legacyImported: async () => !!(await raw.getMeta('legacy-imported')),
    // 合言葉が端末に残っていないときに、画面から以前の合言葉を入れて取り込む
    importLegacy: async secret => {
      const c = window.RN_CLOUD_CONFIG || {};
      const rows = await legacyPull({ url: c.url, key: c.anonKey, secret: String(secret || '') });
      await load();
      const applied = await mergeLegacyRows(rows, { ...stamps, ...outbox });
      for (const [k, ts] of Object.entries(applied)) outbox[k] = stamps[k] = ts;
      await saveState();
      await raw.setMeta('legacy-imported', { at: Date.now(), rows: rows.length, manual: true });
      await syncNow();
      return rows.length;
    },
    setRedirectGuard: fn => { redirectGuard = fn; },
    init,
    signIn,
    signOut,
    syncNow,
    onChange: fn => listeners.push(fn),
    onAuthChange: fn => authListeners.push(fn),
  };
})();
