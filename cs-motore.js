/* Cartella Salute — motore autonomo 2.2.0
   Sostituisce i servizi di claude.ai (window.claude.use) con:
   - archivio: copia locale (IndexedDB) + file privato nel TUO Google Drive, sincronizzato tra PC e telefono
   - originali (PDF/foto): cartella «Cartella Salute (app)/originali» del tuo Drive, con coda se sei offline
   - IA: Google Gemini (chiave gratuita) oppure API Anthropic a consumo, chiave salvata solo sui tuoi dispositivi/Drive
   - salvataggio file: download del browser
   Nessun server intermedio: la pagina parla direttamente con Google e con il motore IA scelto. */
(function () {
  'use strict';
  const VER = '2.2.0';
  const CFGJS = window.CS_CONFIG || {};
  const SCOPE = 'https://www.googleapis.com/auth/drive';
  const DRIVE = 'https://www.googleapis.com/drive/v3';
  const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
  const CART_APP = 'Cartella Salute (app)', CART_ORIG = 'originali', FILE_DATI = 'cartella-salute-dati.json';
  const QRJS = 'https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js';
  const GEM_DEFAULT = 'gemini-3.8-flash';
  const ANT_MODELLI = [['claude-opus-5-5', 'Claude Opus 5.5 (più accurato)'], ['claude-sonnet-5-5', 'Claude Sonnet 5.5 (equilibrato)'], ['claude-haiku-5-5', 'Claude Haiku 5.5 (più economico)']];
  const $ = (s, r = document) => r.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad = n => String(n).padStart(2, '0');
  const kb = n => n > 1048576 ? (n / 1048576).toFixed(1).replace('.', ',') + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
  const rnd = () => Math.random().toString(36).slice(2, 10);
  const clone = o => o == null ? o : JSON.parse(JSON.stringify(o));
  const LS = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage non disponibile */ } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { /* idem */ } }
  };

  /* ================= IndexedDB ================= */
  let pIdb = null;
  function idb() {
    return (pIdb ??= new Promise((res, rej) => {
      const r = indexedDB.open('cartella-salute', 1);
      r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('blob'); };
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    }));
  }
  async function idbOp(store, mode, fn) {
    const d = await idb();
    return new Promise((res, rej) => { const t = d.transaction(store, mode); const q = fn(t.objectStore(store)); t.oncomplete = () => res(q && q.result); t.onerror = () => rej(t.error); });
  }
  const idbGet = (s, k) => idbOp(s, 'readonly', o => o.get(k)).catch(() => undefined);
  const idbPut = (s, k, v) => idbOp(s, 'readwrite', o => o.put(v, k));
  const idbDel = (s, k) => idbOp(s, 'readwrite', o => o.delete(k)).catch(() => null);

  /* ================= stato ================= */
  // docs: { 'visite/<id>': { d: dati, t: ms ultima modifica, x: 1 se eliminato } }
  const ST = { docs: {}, drive: {}, dirty: false, queue: [], quota: null, importati: {}, caricato: false };
  let seq = 0, salvaT = null, pronto = null;
  const pPronto = new Promise(r => { pronto = r; });
  function salvaStato() { clearTimeout(salvaT); salvaT = setTimeout(() => idbPut('kv', 'stato', { docs: ST.docs, drive: ST.drive, dirty: ST.dirty, queue: ST.queue, quota: ST.quota, importati: ST.importati, scambio: ST.scambio }).catch(e => console.warn('IndexedDB', e)), 250); }

  /* ================= Google: accesso ================= */
  const G = { token: null, exp: 0, client: null, stato: 'off', errore: '' };
  (() => { const t = LS.get('cs.tok', null); if (t && t.exp > Date.now() + 60000) { G.token = t.t; G.exp = t.exp; G.stato = 'on'; } })();
  const clientId = () => (LS.get('cs.clientId', '') || CFGJS.googleClientId || '').trim();
  let pGis = null;
  function caricaGis() {
    return (pGis ??= new Promise((res, rej) => {
      if (window.google && google.accounts && google.accounts.oauth2) return res();
      const s = document.createElement('script'); s.src = 'https://accounts.google.com/gsi/client'; s.async = true;
      s.onload = () => res(); s.onerror = () => { pGis = null; rej({ code: 'gis', message: 'non riesco a caricare l\'accesso Google: controlla la connessione' }); };
      document.head.appendChild(s);
    }));
  }
  caricaGis().catch(() => null);
  function connesso() { return !!G.token && G.exp > Date.now() + 30000; }
  async function accedi() {
    if (!clientId()) { vaiSetup('Manca l\'ID client Google: completa il passo 1 qui sotto.'); return false; }
    await caricaGis();
    return new Promise(res => {
      G.client = google.accounts.oauth2.initTokenClient({
        client_id: clientId(), scope: SCOPE, prompt: '',
        callback: r => {
          if (r && r.access_token) {
            G.token = r.access_token; G.exp = Date.now() + (Number(r.expires_in) || 3600) * 1000; G.stato = 'on'; G.errore = '';
            LS.set('cs.tok', { t: G.token, exp: G.exp });
            pill(); renderSetup(); sincronizza(true); res(true);
          } else { G.stato = 'err'; G.errore = (r && (r.error_description || r.error)) || 'accesso non riuscito'; pill(); renderSetup(); res(false); }
        },
        error_callback: e => { G.stato = 'err'; G.errore = (e && (e.message || e.type)) || 'finestra di accesso chiusa'; pill(); renderSetup(); res(false); }
      });
      G.client.requestAccessToken();
    });
  }
  function esci() {
    const t = G.token; G.token = null; G.exp = 0; G.stato = 'off'; LS.del('cs.tok');
    try { if (t && window.google) google.accounts.oauth2.revoke(t, () => {}); } catch (e) { /* già revocato */ }
    pill(); renderSetup();
  }
  function scaduto() { G.token = null; G.exp = 0; G.stato = 'scaduto'; LS.del('cs.tok'); pill(); renderSetup(); }

  async function gfetch(url, opt = {}) {
    if (!connesso()) { if (G.token) scaduto(); throw { code: 'no_google' }; }
    let r;
    try { r = await fetch(url, Object.assign({}, opt, { headers: Object.assign({ Authorization: 'Bearer ' + G.token }, opt.headers || {}) })); }
    catch (e) { throw { code: 'offline', message: 'rete non raggiungibile' }; }
    if (r.status === 401) { scaduto(); throw { code: 'no_google' }; }
    if (!r.ok) {
      let m = ''; try { const j = await r.json(); m = j.error && (j.error.message || j.error.status) || ''; } catch (e) { /* risposta non JSON */ }
      throw { code: r.status === 403 ? 'drive_403' : r.status === 404 ? 'drive_404' : r.status === 429 ? 'rate_limited' : 'drive_http', message: `Google Drive ${r.status}${m ? ': ' + m : ''}` };
    }
    return r;
  }
  const gjson = async (url, opt) => (await gfetch(url, opt)).json();
  const q = s => encodeURIComponent(s);
  async function cercaFile(query, fields = 'files(id,name,modifiedTime,size,mimeType)') {
    const r = await gjson(`${DRIVE}/files?q=${q(query)}&fields=${q(fields)}&pageSize=200&spaces=drive`);
    return r.files || [];
  }
  async function cartellaDrive(nome, padre, crea) {
    const f = await cercaFile(`name = '${nome.replace(/'/g, "\\'")}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false and '${padre}' in parents`);
    if (f[0]) return f[0].id;
    if (!crea) return null;
    const r = await gjson(`${DRIVE}/files?fields=id`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: nome, mimeType: 'application/vnd.google-apps.folder', parents: [padre] }) });
    return r.id;
  }
  async function caricaSuDrive(blob, nome, tipo, padre) {
    const b = 'cs' + rnd() + rnd();
    const meta = JSON.stringify({ name: nome, parents: [padre], mimeType: tipo });
    const body = new Blob([`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${b}\r\nContent-Type: ${tipo}\r\n\r\n`, blob, `\r\n--${b}--`]);
    return gjson(`${UPLOAD}/files?uploadType=multipart&fields=id,size,version,modifiedTime`, { method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + b }, body });
  }
  async function aggiornaFileDrive(id, testo, tipo = 'application/json') {
    return gjson(`${UPLOAD}/files/${id}?uploadType=media&fields=id,version,modifiedTime`, { method: 'PATCH', headers: { 'Content-Type': tipo }, body: testo });
  }
  const scaricaDrive = async id => (await gfetch(`${DRIVE}/files/${id}?alt=media`)).blob();
  const cestinaDrive = id => gjson(`${DRIVE}/files/${id}?fields=id`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }) });

  /* ================= sincronizzazione ================= */
  const SY = { busy: null, stato: 'locale', errore: '', ultimo: 0, pushT: null };
  async function idsDrive() {
    if (ST.drive.cart && ST.drive.orig) return;
    const cart = await cartellaDrive(CART_APP, 'root', true);
    const orig = await cartellaDrive(CART_ORIG, cart, true);
    ST.drive.cart = cart; ST.drive.orig = orig; salvaStato();
  }
  function unisci(remoti) {
    let cambiato = false;
    for (const [k, r] of Object.entries(remoti || {})) {
      const l = ST.docs[k];
      if (!l || (r.t || 0) > (l.t || 0)) { ST.docs[k] = r; cambiato = true; }
    }
    // documenti locali più recenti o assenti dal Drive: da caricare
    for (const [k, l] of Object.entries(ST.docs)) { const r = remoti && remoti[k]; if (!r || (l.t || 0) > (r.t || 0)) { ST.dirty = true; break; } }
    return cambiato;
  }
  function serializza() { return JSON.stringify({ schema: 'cartella-salute-app/1', app: 'Cartella Salute', versione: VER, aggiornato: new Date().toISOString(), docs: ST.docs }); }
  async function _sync(forza, forza0) {
    await idsDrive();
    if (!ST.drive.file) {
      const f = await cercaFile(`name = '${FILE_DATI}' and '${ST.drive.cart}' in parents and trashed = false`, 'files(id,modifiedTime)');
      if (f[0]) ST.drive.file = f[0].id;
      else { const r = await caricaSuDrive(new Blob([serializza()], { type: 'application/json' }), FILE_DATI, 'application/json', ST.drive.cart); ST.drive.file = r.id; ST.drive.version = r.version; ST.dirty = false; salvaStato(); }
    }
    let meta;
    try { meta = await gjson(`${DRIVE}/files/${ST.drive.file}?fields=id,version,trashed`); }
    catch (e) { if (e.code === 'drive_404' && !forza0) { ST.drive = {}; ST.dirty = true; return _sync(forza, true); } throw e; }
    if (meta.trashed && !forza0) { ST.drive = {}; ST.dirty = true; return _sync(forza, true); } // cartella o file cancellati: li ricreo con i dati locali
    if (forza || String(meta.version) !== String(ST.drive.version)) {
      const txt = await (await scaricaDrive(ST.drive.file)).text();
      let rem = {}; try { rem = JSON.parse(txt).docs || {}; } catch (e) { throw { code: 'drive_dati', message: 'il file dei dati su Drive non è leggibile' }; }
      ST.drive.version = meta.version;
      if (unisci(rem)) emetti();
    }
    await svuotaCoda();
    if (forza || Date.now() - ((ST.scambio && ST.scambio.controllato) || 0) > 180000) {
      try { await riceviDallArtefatto(); } catch (e) { console.warn('scambio artefatto', e); ST.scambio = Object.assign({}, ST.scambio, { errore: msg(e) }); }
    }
    if (ST.dirty) {
      const mio = seq;
      const r = await aggiornaFileDrive(ST.drive.file, serializza());
      ST.drive.version = r.version;
      if (mio === seq) ST.dirty = false;
    }
    if (!ST.quota || Date.now() - (ST.quota.t || 0) > 600000) {
      try { const a = await gjson(`${DRIVE}/about?fields=storageQuota`); ST.quota = { limit: Number(a.storageQuota.limit) || 0, usage: Number(a.storageQuota.usage) || 0, t: Date.now() }; } catch (e) { /* quota non letta */ }
    }
    salvaStato();
  }
  function sincronizza(forza) {
    if (!connesso()) { pill(); return Promise.resolve(false); }
    if (SY.busy) return SY.busy.then(() => (ST.dirty || forza) ? sincronizza(forza) : true);
    SY.stato = 'sync'; pill();
    SY.busy = _sync(forza).then(() => { SY.stato = 'ok'; SY.errore = ''; SY.ultimo = Date.now(); return true; })
      .catch(e => { SY.stato = e && e.code === 'no_google' ? 'locale' : 'err'; SY.errore = msg(e); console.warn('sync', e); return false; })
      .finally(() => { SY.busy = null; pill(); emetti(); if (ST.dirty && connesso() && SY.stato === 'ok') pianificaPush(); });
    return SY.busy;
  }
  function pianificaPush() { clearTimeout(SY.pushT); SY.pushT = setTimeout(() => sincronizza(false), 1500); }
  let pollT = null, pollMs = 60000;
  function poll() { clearTimeout(pollT); pollT = setTimeout(() => { if (document.visibilityState === 'visible') sincronizza(false); poll(); }, pollMs); }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') sincronizza(false); });
  window.addEventListener('online', () => sincronizza(false));

  /* ================= ricezione dall'artefatto claude.ai =================
     L'artefatto (pulsante «Sincronizza con l'app GitHub») lascia in «Salute condivisa/cartella-salute-scambio»
     i pacchetti dall-artefatto-*.json e gli originali nuovi. Qui li applico (vince la modifica più recente),
     sposto gli originali nella cartella dell'app e cestino i pacchetti letti. */
  const tsIso = x => (x ? Date.parse(x) || 0 : 0);
  async function riceviDallArtefatto() {
    ST.scambio = Object.assign({}, ST.scambio, { controllato: Date.now(), errore: '' });
    const condivise = await cercaFile(`name = 'Salute condivisa' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`);
    let applicati = 0, pacchetti = 0;
    for (const cart of condivise) {
      const sub = await cercaFile(`name = 'cartella-salute-scambio' and mimeType = 'application/vnd.google-apps.folder' and trashed = false and '${cart.id}' in parents`);
      for (const s of sub) {
        const tutti = await cercaFile(`'${s.id}' in parents and trashed = false`);
        const msgs = tutti.filter(f => /^dall-artefatto-.*\.json$/.test(f.name)).sort((a, b) => (a.name < b.name ? -1 : 1));
        if (!msgs.length) continue;
        await idsDrive();
        for (const m of msgs) {
          let pac;
          try { pac = JSON.parse(await (await scaricaDrive(m.id)).text()); } catch (e) { continue; }
          if (!pac || pac.schema !== 'cs-scambio/1') continue;
          for (const v of pac.visite || []) {
            if (!v || !v.id || !v.d) continue;
            const k = 'visite/' + v.id, l = ST.docs[k];
            const tl = l ? (l.x ? Number(l.t) || 0 : tsIso(l.d && (l.d.aggiornato || l.d.creato))) : -1;
            if (tsIso(v.d.aggiornato || v.d.creato) > tl || !l) { ST.docs[k] = { d: v.d, t: Date.now() }; applicati++; }
          }
          for (const e of pac.eliminati || []) {
            const k = 'visite/' + e.id, l = ST.docs[k];
            if (l && !l.x && tsIso(e.quando) > tsIso(l.d && (l.d.aggiornato || l.d.creato))) { ST.docs[k] = { x: 1, t: Date.now() }; applicati++; }
          }
          if (pac.profilo) {
            const l = ST.docs['profilo/io'];
            if (!l || l.x || tsIso(pac.profilo.aggiornato) > tsIso(l.d && l.d.aggiornato)) { ST.docs['profilo/io'] = { d: pac.profilo, t: Date.now() }; applicati++; }
          }
          pacchetti++;
        }
        // originali arrivati con i pacchetti: li sposto nella cartella dell'app
        for (const f of tutti.filter(f => !/^dall-artefatto-.*\.json$/.test(f.name) && f.mimeType !== 'application/vnd.google-apps.folder')) {
          try { await gjson(`${DRIVE}/files/${f.id}?addParents=${ST.drive.orig}&removeParents=${s.id}&fields=id`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{}' }); } catch (e) { console.warn('sposta', f.name, e); }
        }
        for (const m of msgs) { try { await cestinaDrive(m.id); } catch (e) { /* già tolto */ } }
      }
    }
    if (applicati) { ST.dirty = true; seq++; emetti(); }
    if (pacchetti) ST.scambio = Object.assign({}, ST.scambio, { ricevuto: Date.now(), n: applicati, pacchetti });
    salvaStato();
    return applicati;
  }

  /* ================= coda originali (offline) ================= */
  async function svuotaCoda() {
    if (!ST.queue.length) return;
    await idsDrive();
    for (const it of ST.queue.slice()) {
      if (it.op === 'up') {
        const b = await idbGet('blob', it.id);
        if (!b) { ST.queue = ST.queue.filter(x => x !== it); continue; }
        const r = await caricaSuDrive(b, it.nome || it.id, it.tipo || b.type || 'application/octet-stream', ST.drive.orig);
        await idbPut('blob', r.id, b); await idbDel('blob', it.id);
        sostituisciId(it.id, r.id);
      } else if (it.op === 'del') {
        try { await cestinaDrive(it.id); } catch (e) { if (e.code !== 'drive_404') throw e; }
      }
      ST.queue = ST.queue.filter(x => x !== it); salvaStato();
    }
  }
  function sostituisciId(vecchio, nuovo) {
    const now = Date.now();
    for (const [k, v] of Object.entries(ST.docs)) {
      if (!k.startsWith('visite/') || v.x || !v.d || !Array.isArray(v.d.allegati)) continue;
      if (v.d.allegati.some(a => a && a.id === vecchio)) { v.d.allegati = v.d.allegati.map(a => a && a.id === vecchio ? Object.assign({}, a, { id: nuovo }) : a); v.t = now; ST.dirty = true; seq++; }
    }
    emetti();
  }

  /* ================= API stile database (quella che la pagina già usa) ================= */
  const L = { col: new Set(), doc: new Map() };
  let emT = null;
  function emetti() { clearTimeout(emT); emT = setTimeout(_emetti, 0); }
  function snapDoc(path) { const v = ST.docs[path]; const ok = !!(v && !v.x && v.d); return { exists: ok, id: path.split('/').pop(), data: () => ok ? clone(v.d) : undefined }; }
  function _emetti() {
    if (!ST.caricato) return;
    const pend = ST.dirty || ST.queue.length > 0;
    const docs = Object.entries(ST.docs).filter(([k, v]) => k.startsWith('visite/') && !v.x && v.d)
      .map(([k, v]) => ({ id: k.slice(7), data: () => clone(v.d), _d: v.d.data || '' }))
      .sort((a, b) => a._d < b._d ? 1 : a._d > b._d ? -1 : 0);
    L.col.forEach(f => { try { f({ docs, metadata: { hasPendingWrites: pend } }); } catch (e) { console.error(e); } });
    L.doc.forEach((set, path) => set.forEach(f => { try { f(snapDoc(path)); } catch (e) { console.error(e); } }));
    pill();
  }
  function scrivi(path, fn) {
    const v = ST.docs[path]; const prima = v && !v.x && v.d ? v.d : null;
    const d = fn(prima);
    ST.docs[path] = d === null ? { x: 1, t: Date.now() } : { d: clone(d), t: Date.now() };
    ST.dirty = true; seq++; salvaStato(); emetti();
    if (connesso()) pianificaPush();
    return Promise.resolve();
  }
  function docRef(path) {
    return {
      id: path.split('/').pop(),
      get: () => pPronto.then(() => snapDoc(path)),
      set: data => scrivi(path, () => data),
      update: data => scrivi(path, p => Object.assign({}, p || {}, data)),
      delete: () => scrivi(path, () => null),
      onSnapshot(cb) { if (!L.doc.has(path)) L.doc.set(path, new Set()); L.doc.get(path).add(cb); if (ST.caricato) setTimeout(() => cb(snapDoc(path)), 0); return () => L.doc.get(path).delete(cb); }
    };
  }
  function colRef(nome) {
    const c = {
      doc: id => docRef(nome + '/' + id),
      orderBy: () => c, limit: () => c,
      onSnapshot(cb) { L.col.add(cb); if (ST.caricato) emetti(); return () => L.col.delete(cb); }
    };
    return c;
  }
  const DB = { collection: colRef, doc: docRef };

  /* ================= originali ================= */
  const ASSETS = {
    async upload(blob, opt = {}) {
      const tipo = opt.type || blob.type || 'application/octet-stream';
      const nome = opt.nome || ('documento-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + (tipo === 'application/pdf' ? '.pdf' : tipo.startsWith('image/') ? '.jpg' : ''));
      if (connesso()) {
        try { await idsDrive(); const r = await caricaSuDrive(blob, nome, tipo, ST.drive.orig); await idbPut('blob', r.id, blob).catch(() => null); return { id: r.id, sizeBytes: Number(r.size) || blob.size }; }
        catch (e) { if (!['offline', 'no_google'].includes(e.code)) throw e; }
      }
      const id = 'l_' + Date.now().toString(36) + rnd();
      await idbPut('blob', id, blob);
      ST.queue.push({ op: 'up', id, nome, tipo }); salvaStato(); pill();
      return { id, sizeBytes: blob.size };
    },
    async delete(id) {
      await idbDel('blob', id);
      if (String(id).startsWith('l_')) { ST.queue = ST.queue.filter(x => x.id !== id); salvaStato(); return; }
      if (connesso()) { try { await cestinaDrive(id); return; } catch (e) { if (e.code === 'drive_404') return; if (!['offline', 'no_google'].includes(e.code)) throw e; } }
      ST.queue.push({ op: 'del', id }); salvaStato();
    },
    async list() {
      let bytes = 0, files = 0;
      for (const [k, v] of Object.entries(ST.docs)) if (k.startsWith('visite/') && !v.x && v.d) for (const a of (v.d.allegati || [])) if (a && a.id) { bytes += Number(a.size) || 0; files++; }
      const qq = ST.quota;
      return { usage: { bytes, files, maxFiles: 100000, maxBytes: qq && qq.limit ? qq.limit : 16106127360, driveUsage: qq ? qq.usage : null, driveLimit: qq ? qq.limit : null } };
    }
  };
  async function blobDi(id) {
    const c = await idbGet('blob', id); if (c) return c;
    if (String(id).startsWith('l_')) throw { code: 'fetch', message: 'il documento è in coda di caricamento su un altro dispositivo' };
    if (!connesso()) throw { code: 'no_google' };
    const b = await scaricaDrive(id);
    idbPut('blob', id, b).catch(() => null);
    return b;
  }

  /* ================= salvataggio file ================= */
  const DOWNLOADS = {
    async save({ filename, data }) {
      const tipo = /\.json$/i.test(filename) ? 'application/json' : /\.csv$/i.test(filename) ? 'text/csv;charset=utf-8' : /\.pdf$/i.test(filename) ? 'application/pdf' : 'application/octet-stream';
      const b = data instanceof Blob ? data : new Blob([data], { type: tipo });
      const u = URL.createObjectURL(b); const a = document.createElement('a');
      a.href = u; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(u), 60000);
    }
  };

  /* ================= IA: catena dal gratis al pagamento =================
     1) chat assistita col TUO abbonamento Claude.ai (o Copilot / Gemini web): gratis, l'utente incolla
     2) Google Gemini con chiave gratuita: automatico
     3) Claude con API Anthropic: automatico, a pagamento, solo se c'è la chiave
     Se un motore non è configurato, non risponde o viene saltato, si passa al successivo. */
  const CHAT = {
    claude: { nome: 'Claude.ai (il tuo abbonamento)', url: 'https://claude.ai/new' },
    copilot: { nome: 'Copilot', url: 'https://copilot.microsoft.com/' },
    gemini: { nome: 'Gemini (sito web)', url: 'https://gemini.google.com/app' }
  };
  function cfgIA() {
    const base = { usaChat: true, chat: 'claude', usaGemini: true, usaClaude: true, chiaveGemini: '', modelloGemini: '', chiaveAnthropic: '', modelloAnthropic: 'claude-sonnet-5-5', condividi: true };
    let l = LS.get('cs.ia', null);
    if (!l) { const v = ST.docs['config/ia']; l = v && !v.x && v.d ? v.d : null; }
    if (!l) return base;
    const c = Object.assign({}, base, l);
    if (l.motore && l.usaChat === undefined) { c.usaChat = true; c.usaGemini = l.motore !== 'nessuno'; c.usaClaude = true; } // configurazione 2.0.0
    if (!CHAT[c.chat]) c.chat = 'claude';
    return c;
  }
  function salvaCfgIA(c) {
    LS.set('cs.ia', c);
    if (c.condividi) scrivi('config/ia', () => Object.assign({}, c, { aggiornato: new Date().toISOString() }));
    else if (ST.docs['config/ia'] && !ST.docs['config/ia'].x) scrivi('config/ia', () => null);
  }
  function motori(c = cfgIA()) {
    const m = [];
    if (c.usaChat) m.push('chat');
    if (c.usaGemini && c.chiaveGemini) m.push('gemini');
    if (c.usaClaude && c.chiaveAnthropic) m.push('anthropic');
    return m;
  }
  const NOMI = { chat: 'chat assistita', gemini: 'Gemini gratuito', anthropic: 'Claude API (a pagamento)' };
  function iaPronta() { return motori().length > 0; }
  function iaAutomatica() { return motori().some(m => m !== 'chat'); }
  function nomeIA() { const c = cfgIA(); const m = motori(c); return m.length ? m.map(x => x === 'chat' ? 'chat ' + CHAT[c.chat].nome : NOMI[x]).join(' → ') : 'nessuna'; }
  const b64 = blob => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] || ''); r.onerror = () => rej({ code: 'image_rejected' }); r.readAsDataURL(blob); });
  function unisciTurni(msgs) {
    const out = [];
    for (const m of msgs) { const role = m.role === 'assistant' ? 'assistant' : 'user'; const t = String(m.content || ''); if (out.length && out[out.length - 1].role === role) out[out.length - 1].content += '\n\n' + t; else out.push({ role, content: t }); }
    return out;
  }
  // elenco dei modelli Flash dal più nuovo al più vecchio: se il primo è sovraccarico si passa al successivo
  async function modelliGemini(c) {
    if (c.modelloGemini) return [c.modelloGemini];
    const cache = LS.get('cs.gemLista', null);
    if (cache && cache.t > Date.now() - 3 * 864e5 && Array.isArray(cache.m) && cache.m.length) return cache.m;
    try {
      const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=300', { headers: { 'x-goog-api-key': c.chiaveGemini } });
      if (r.ok) {
        const j = await r.json();
        const ver = n => { const m = n.match(/^models\/gemini-(\d+(?:\.\d+)?)-flash$/); return m ? Number(m[1]) : -1; };
        const lista = (j.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent') && ver(m.name) >= 3).sort((a, b) => ver(b.name) - ver(a.name)).map(m => m.name.replace(/^models\//, '')).slice(0, 4);
        if (lista.length) { LS.set('cs.gemLista', { m: lista, t: Date.now() }); return lista; }
      }
    } catch (e) { /* uso il predefinito */ }
    return [GEM_DEFAULT];
  }
  const modelloGemini = async c => (await modelliGemini(c))[0];
  // una richiesta con tempo massimo, che rispetta anche l'interruzione dell'utente
  async function fetchTempo(url, opt, signal, ms, chi) {
    const ac = new AbortController(); let scaduto = false;
    const t = setTimeout(() => { scaduto = true; ac.abort(); }, ms);
    const su = () => ac.abort(); if (signal) signal.addEventListener('abort', su);
    try {
      const r = await fetch(url, Object.assign({}, opt, { signal: ac.signal }));
      const j = await r.json().catch(() => ({}));
      return { r, j };
    } catch (e) {
      if (scaduto) throw { code: 'ia_timeout', message: `${chi} non ha risposto in ${Math.round(ms / 1000)} s` };
      if (signal && signal.aborted) throw { code: 'cancelled' };
      throw { code: 'offline', message: `${chi} non raggiungibile: controlla la connessione` };
    } finally { clearTimeout(t); if (signal) signal.removeEventListener('abort', su); }
  }
  async function viaGemini(turni, imgs, json, signal, c) {
    const lista = await modelliGemini(c);
    const contents = turni.map((m, i) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: (i === 0 ? imgs.map(x => ({ inline_data: { mime_type: x.tipo, data: x.dati } })) : []).concat([{ text: m.content }]) }));
    const body = JSON.stringify({ contents, generationConfig: Object.assign({ maxOutputTokens: 16384 }, json ? { responseMimeType: 'application/json' } : {}) });
    const attesa = imgs.length ? 120000 : 60000;
    let ultimo = null, j = null;
    for (const modello of lista) {
      let res;
      try { res = await fetchTempo(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modello)}:generateContent`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': c.chiaveGemini }, body }, signal, attesa, modello); }
      catch (e) { if (e.code === 'ia_timeout') { ultimo = e; continue; } throw e; }
      if (res.r.ok) { j = res.j; LS.set('cs.gemUsato', modello); break; }
      const st = res.r.status, m = res.j.error && res.j.error.message;
      ultimo = erroreIA(st, m, 'Gemini');
      if (![404, 429, 500, 503].includes(st)) throw ultimo;
    }
    if (!j) throw ultimo || { code: 'ia_http', message: 'Gemini non disponibile' };
    if (j.promptFeedback && j.promptFeedback.blockReason) throw { code: 'refused' };
    const cand = (j.candidates || [])[0];
    if (!cand) throw { code: 'empty_completion' };
    if (/SAFETY|PROHIBITED|BLOCKLIST|RECITATION/.test(cand.finishReason || '')) throw { code: 'refused' };
    const text = ((cand.content && cand.content.parts) || []).filter(p => p && p.text && !p.thought).map(p => p.text).join('');
    if (!text) throw { code: 'empty_completion' };
    return { text, truncated: cand.finishReason === 'MAX_TOKENS', motore: 'Gemini (' + (LS.get('cs.gemUsato', '') || lista[0]) + ')' };
  }
  async function viaAnthropic(turni, imgs, json, signal, c) {
    const modello = c.modelloAnthropic || 'claude-sonnet-5-5';
    const messages = turni.map((m, i) => ({ role: m.role, content: (i === 0 ? imgs.map(x => ({ type: 'image', source: { type: 'base64', media_type: x.tipo, data: x.dati } })) : []).concat([{ type: 'text', text: m.content }]) }));
    const conFallback = /^claude-(opus-5-5|sonnet-5-5|fable)/.test(modello);
    const headers = { 'Content-Type': 'application/json', 'x-api-key': c.chiaveAnthropic, 'anthropic-version': '2026-10-21', 'anthropic-dangerous-direct-browser-access': 'true' };
    if (conFallback) headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
    const body = Object.assign({ model: modello, max_tokens: 16000, messages }, conFallback ? { fallbacks: 'default' } : {});
    const { r, j } = await fetchTempo('https://api.anthropic.com/v1/messages', { method: 'POST', headers, body: JSON.stringify(body) }, signal, 180000, 'Claude API');
    if (!r.ok) throw erroreIA(r.status, j.error && j.error.message, 'Claude API');
    if (j.stop_reason === 'refusal') throw { code: 'refused' };
    const text = (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    if (!text) throw { code: 'empty_completion' };
    return { text, truncated: j.stop_reason === 'max_tokens', motore: 'Claude API (' + modello + ')' };
  }
  // testo da incollare nella chat esterna
  function testoChat(turni, json, nImg) {
    let t;
    if (turni.length === 1) t = turni[0].content;
    else {
      const ultimo = turni[turni.length - 1].content;
      t = turni[0].content + '\n\nCONVERSAZIONE FIN QUI:\n' + turni.slice(1, -1).map(m => (m.role === 'user' ? 'IO: ' : 'ASSISTENTE: ') + m.content).join('\n\n') + '\n\nNUOVA DOMANDA: ' + ultimo;
    }
    if (nImg) t += '\n\n(Il documento è nel file che ho allegato a questo messaggio.)';
    if (json) t += '\n\nIMPORTANTE: rispondi SOLO con l\'oggetto JSON richiesto, in un unico blocco di codice, senza altro testo.';
    return t;
  }
  let chatAperta = null;
  function viaChat(turni, imgs, json, signal, c) {
    return new Promise((res, rej) => {
      const testo = testoChat(turni, json, imgs.length);
      let m = $('#csChatIA');
      if (!m) {
        m = document.createElement('div'); m.id = 'csChatIA'; m.className = 'sheet'; m.setAttribute('role', 'dialog'); m.setAttribute('aria-label', 'Chat assistita');
        document.body.appendChild(m);
      }
      const ch = CHAT[c.chat];
      const lungo = testo.length > 9000;
      m.innerHTML = `<div class="sheet-bar"><div class="wrap"><button type="button" class="back" data-x="annulla"><svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg>Annulla</button><span class="tt">Chat assistita</span></div></div>
        <div class="wrap body">
          <div class="next"><b>PROSSIMO PASSO:</b> usa il tuo abbonamento senza costi extra, in 4 passi.</div>
          <div class="card">
            <h3>1 · Copia la domanda</h3>
            <p class="mu">${testo.length.toLocaleString('it-IT')} caratteri preparati dall'app.${lungo ? ' <b>Testo lungo:</b> Copilot gratuito potrebbe non accettarlo, usa Claude.ai.' : ''}</p>
            <button class="btn" type="button" data-x="copia">Copia la domanda</button>
            <div class="op" id="csChatOp" hidden></div>
          </div>
          <div class="card">
            <h3>2 · Apri la chat e incolla</h3>
            <p class="mu">Si apre in una nuova scheda: incolla con <b>Ctrl+V</b>${imgs.length ? ', <b>allega il PDF o la foto del referto</b> (graffetta)' : ''} e invia.</p>
            <div class="row">${Object.entries(CHAT).map(([k, x]) => `<a class="btn ${k === c.chat ? '' : 'sec'}" href="${x.url}" target="_blank" rel="noopener" data-chat="${k}">${esc(x.nome)}</a>`).join('')}</div>
          </div>
          <div class="card">
            <h3>3 · Copia la risposta e incollala qui</h3>
            <p class="mu">Nella chat usa il pulsante «Copia» sotto la risposta, poi incolla qui sotto.</p>
            <textarea id="csChatRisp" rows="8" style="width:100%;border-radius:10px;border:1px solid var(--line);background:var(--bg);padding:10px 12px"></textarea>
            <div class="note-box err" id="csChatErr" hidden></div>
          </div>
          <div class="row">
            <button class="btn" type="button" data-x="usa">4 · Usa questa risposta</button>
            ${motori(c).length > 1 ? `<button class="btn sec" type="button" data-x="salta">Salta: usa il motore successivo (${esc(NOMI[motori(c)[1]])})</button>` : ''}
          </div>
        </div>`;
      m.hidden = false; document.body.style.overflow = 'hidden'; m.scrollTop = 0;
      const chiudi = () => { m.hidden = true; document.body.style.overflow = ''; chatAperta = null; if (signal) signal.removeEventListener('abort', ab); };
      const ab = () => { chiudi(); rej({ code: 'cancelled' }); };
      if (signal) signal.addEventListener('abort', ab);
      chatAperta = { chiudi };
      m.onclick = async e => {
        const b = e.target.closest('[data-x],[data-chat]'); if (!b) return;
        if (b.dataset.chat) { const n = Object.assign({}, cfgIA(), { chat: b.dataset.chat }); LS.set('cs.ia', n); return; }
        const x = b.dataset.x;
        if (x === 'copia') {
          const o = Op($('#csChatOp')); o.start('Copia negli appunti');
          try { await navigator.clipboard.writeText(testo); o.ok('domanda copiata: ora apri la chat e incolla'); }
          catch (er) { o.err('copia non riuscita: seleziona il testo a mano'); const ta = $('#csChatRisp'); ta.value = testo; ta.select(); }
        } else if (x === 'usa') {
          const t = $('#csChatRisp').value.trim(); const err = $('#csChatErr');
          if (!t || t === testo) { err.hidden = false; err.textContent = 'Incolla qui la risposta della chat prima di continuare.'; return; }
          if (json) { try { leggiJson(t); } catch (er) { err.hidden = false; err.textContent = 'La risposta incollata non contiene il JSON richiesto: copia tutta la risposta (pulsante «Copia» della chat) e riprova.'; return; } }
          chiudi(); res({ text: t, truncated: false, motore: 'chat ' + CHAT[cfgIA().chat].nome });
        } else if (x === 'salta') { chiudi(); rej({ code: 'saltato', message: 'chat assistita saltata' }); }
        else if (x === 'annulla') { chiudi(); rej({ code: 'cancelled' }); }
      };
    });
  }
  async function chiamaIA(msgs, { json = false, images = [], signal, solo } = {}) {
    const c = cfgIA();
    const lista = solo ? [solo] : motori(c);
    if (!lista.length) throw { code: 'no_sample' };
    const turni = unisciTurni(msgs);
    if (!turni.length || turni[0].role !== 'user') throw { code: 'empty_completion' };
    const imgs = [];
    for (const b of images || []) imgs.push({ tipo: b.type || 'image/jpeg', dati: await b64(b) });
    const errori = [];
    for (const mo of lista) {
      if (signal && signal.aborted) throw { code: 'cancelled' };
      try {
        const r = mo === 'chat' ? await viaChat(turni, imgs, json, signal, c) : mo === 'gemini' ? await viaGemini(turni, imgs, json, signal, c) : await viaAnthropic(turni, imgs, json, signal, c);
        LS.set('cs.iaUsato', r.motore);
        return r;
      } catch (e) {
        if (e && e.code === 'cancelled') throw e;
        errori.push(`${NOMI[mo]}: ${msgIA(e)}`);
      }
    }
    throw { code: 'ia_tutti', message: 'nessun motore IA ha risposto (' + errori.join(' · ') + ')' };
  }
  function erroreIA(st, m, chi) {
    if (st === 401 || st === 403 || (st === 400 && /api key|API_KEY|invalid.*key/i.test(m || ''))) return { code: 'chiave_ia', message: `${chi}: chiave non valida o senza permessi` };
    if (st === 402 || /credit|billing|balance/i.test(m || '')) return { code: 'credito', message: `${chi}: credito esaurito o fatturazione non attiva` };
    if (st === 429 || st === 529) return { code: 'rate_limited', message: `${chi}: troppe richieste o limite gratuito raggiunto` };
    if (st === 413 || /too long|too large|exceeds/i.test(m || '')) return { code: 'prompt_too_large' };
    return { code: 'ia_http', message: `${chi} ${st}${m ? ': ' + m.slice(0, 140) : ''}` };
  }
  function leggiJson(t) {
    let s = String(t || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    try { return JSON.parse(s); } catch (e) { /* provo a isolare l'oggetto */ }
    const a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch (e) { /* non valido */ } }
    throw { code: 'invalid_json' };
  }
  function SAMPLE(prompt, opts = {}) {
    const msgs = Array.isArray(prompt) ? prompt : [{ role: 'user', content: String(prompt) }];
    return chiamaIA(msgs, opts).then(r => { if (opts.onText) try { opts.onText({ text: r.text }); } catch (e) { /* solo anteprima */ } return r; });
  }
  SAMPLE.json = async (prompt, opts = {}) => leggiJson((await chiamaIA([{ role: 'user', content: String(prompt) }], Object.assign({}, opts, { json: true }))).text);
  SAMPLE.limits = async () => ({ images: { maxCount: 8 } }); // se l'IA non è configurata l'errore «no_sample» arriva alla chiamata

  /* ================= window.claude (compatibilità con la pagina) ================= */
  window.claude = { use: name => Promise.resolve({ db: DB, assets: ASSETS, downloads: DOWNLOADS, sample: SAMPLE }[name] || null) };

  /* ================= messaggi ================= */
  function msg(e) {
    const c = e && e.code;
    return ({
      no_google: 'Google Drive non collegato: premi «Accedi a Google» (in alto o in Altro).',
      offline: (e && e.message) || 'connessione assente: i dati restano su questo dispositivo e si sincronizzano al ritorno della rete.',
      rate_limited: 'troppe richieste: riprova tra qualche minuto.',
      gis: (e && e.message) || 'accesso Google non disponibile.'
    })[c] || (e && e.message) || 'errore imprevisto' + (c ? ` [${c}]` : '');
  }

  /* ================= indicatore in alto ================= */
  function pill() {
    const el = $('#sync'); if (!el) return;
    const pend = ST.dirty || ST.queue.length > 0;
    let k, t;
    if (!clientId()) { k = 'warn'; t = 'Configura Google'; }
    else if (!connesso()) { k = 'warn'; t = G.stato === 'scaduto' ? 'Riaccedi a Google' : 'Accedi a Google'; }
    else if (SY.stato === 'sync') { k = 'wait'; t = 'Sincronizzo…'; }
    else if (SY.stato === 'err') { k = 'err'; t = 'Errore Drive'; }
    else if (pend) { k = 'wait'; t = 'Da sincronizzare'; }
    else { k = 'ok'; t = 'Sincronizzato'; }
    el.className = 'sync ' + k; el.lastElementChild.textContent = t;
    el.title = SY.errore ? 'Ultimo errore: ' + SY.errore : (ST.queue.length ? `${ST.queue.length} documenti in coda` : 'Stato della sincronizzazione con il tuo Google Drive');
    el.style.cursor = 'pointer';
    statoSetup();
    const b = $('#csBanner');
    if (b) {
      const manca = !clientId() ? 1 : !connesso() ? 2 : !iaPronta() ? 3 : 0;
      b.hidden = !manca;
      if (manca) b.innerHTML = `<b>PROSSIMO PASSO:</b> ${manca === 1 ? 'collega l\'app al tuo Google Drive (passo 1 in Altro).' : manca === 2 ? 'accedi a Google per sincronizzare i dati tra PC e telefono.' : 'attiva almeno un motore IA (Altro › Motore IA).'} <button type="button" class="btn sec sm" id="csVaiSetup">${manca === 2 ? 'Accedi a Google' : 'Apri impostazioni'}</button>`;
    }
  }
  document.addEventListener('click', e => {
    if (e.target.closest('#sync')) { if (clientId() && !connesso()) accedi(); else if (connesso()) sincronizza(true); else vaiSetup(); }
    if (e.target.closest('#csVaiSetup')) { if (clientId() && !connesso()) accedi(); else vaiSetup(); }
  });
  function vaiSetup(avviso) {
    const t = document.querySelector('nav.tabs button[data-v="altro"]'); if (t) t.click();
    const c = $('#cardSetup'); if (c) setTimeout(() => c.scrollIntoView({ block: 'start', behavior: 'smooth' }), 50);
    if (avviso) { const n = $('#csSetupAvviso'); if (n) { n.hidden = false; n.textContent = avviso; } }
  }

  /* ================= misuratore spazio ================= */
  function meter() {
    const qq = ST.quota; let app = 0;
    try { app = new Blob([JSON.stringify(ST.docs)]).size; } catch (e) { /* stima non disponibile */ }
    for (const [k, v] of Object.entries(ST.docs)) if (k.startsWith('visite/') && !v.x && v.d) for (const a of (v.d.allegati || [])) if (a && a.id) app += Number(a.size) || 0;
    const max = qq && qq.limit ? qq.limit : 16106127360, tot = qq && qq.usage ? qq.usage : app;
    return { tot, max, app, title: `Google Drive: ${qq ? kb(qq.usage) + ' usati su ' + kb(qq.limit) : 'spazio non ancora letto (accedi a Google)'} · di cui Cartella Salute ${kb(app)}${ST.queue.length ? ` · ${ST.queue.length} documenti in coda` : ''}` };
  }

  /* ================= impostazioni (card in Altro) ================= */
  function Op(el) {
    let t0 = 0, tk = null;
    el.innerHTML = '<div class="op-head"><span class="op-name"></span><span class="op-time">0:00</span></div><div class="pbar"><i></i></div><div class="op-state"></div><div class="op-out"></div>';
    const qq = s => el.querySelector(s);
    const clock = () => { const s = Math.floor((Date.now() - t0) / 1000); qq('.op-time').textContent = `${Math.floor(s / 60)}:${pad(s % 60)}`; };
    const secs = () => ((Date.now() - t0) / 1000).toFixed(1).replace('.', ',');
    return {
      start(n) { t0 = Date.now(); el.hidden = false; el.className = 'op run'; qq('.op-name').textContent = n; qq('.op-out').textContent = ''; this.set(2, 'In corso…'); clearInterval(tk); tk = setInterval(clock, 250); },
      set(p, t) { qq('.pbar i').style.width = p + '%'; if (t) qq('.op-state').textContent = t; },
      ok(m) { const s = secs(); clearInterval(tk); clock(); el.className = 'op ok'; this.set(100, 'Finito.'); qq('.op-out').textContent = `OK – ${m} (${s} s)`; },
      err(m) { const s = secs(); clearInterval(tk); clock(); el.className = 'op err'; qq('.op-state').textContent = 'Interrotto.'; qq('.op-out').textContent = `ERRORE – ${m} (${s} s)`; }
    };
  }
  function renderSetup() {
    const C = $('#cardSetup'); if (!C) return;
    const c = cfgIA(); const on = connesso();
    const ae = document.activeElement;
    if (ae && C.contains(ae) && /^(INPUT|SELECT|TEXTAREA)$/.test(ae.tagName) && ae.type !== 'file') return; // non riscrivo mentre stai digitando
    C.innerHTML = `
      <div class="pc-head"><svg class="pc-logo${SY.stato === 'sync' ? ' busy' : ''}" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><g class="arr"><path d="M8 12a4 4 0 0 1 7-2.6M16 12a4 4 0 0 1-7 2.6"/><path d="M15.4 7v2.4H13M8.6 17v-2.4H11"/></g></svg><h3>Collegamenti e IA</h3></div>
      <p class="mu" style="margin:0">L'app funziona senza abbonamento Claude: i dati stanno nel <b>tuo Google Drive</b> (cartella «${esc(CART_APP)}») e una copia resta su questo dispositivo, così si apre anche offline.</p>
      <div class="note-box warn" id="csSetupAvviso" hidden></div>
      <div class="passi"><span id="csP1"></span><span id="csP2"></span><span id="csP3"></span></div>
      <fieldset><legend>1 · Google Drive</legend>
        <dl class="info"><dt>Stato</dt><dd id="csStG"></dd>
        <dt>Sincronizzazione</dt><dd id="csStS"></dd>
        <dt>Schede</dt><dd id="csStN"></dd></dl>
        <details class="more" ${clientId() ? '' : 'open'}><summary>ID client Google ${clientId() ? '(impostato)' : '(da inserire)'}</summary>
          <div class="field"><label for="csClient">ID client OAuth (termina con .apps.googleusercontent.com)</label><input id="csClient" value="${esc(clientId())}" placeholder="123…apps.googleusercontent.com" autocomplete="off"></div>
          <p class="mu" style="margin:0">Si crea una volta sola su console.cloud.google.com: la procedura è nel LEGGIMI. Se è già scritto in config.js non serve inserirlo qui.</p>
          <button class="btn ghost sm" type="button" id="csSalvaClient">Salva ID client</button></details>
        <div class="row"><button class="btn" type="button" id="csAccedi" ${clientId() ? '' : 'disabled'}>${on ? 'Sincronizza ora' : 'Accedi a Google'}</button>${on ? '<button class="btn ghost" type="button" id="csEsci">Disconnetti</button>' : ''}</div>
      </fieldset>
      <fieldset><legend>2 · Motore IA</legend>
        <p class="mu" style="margin:0">L'app prova i motori in quest'ordine, <b>dal gratis al pagamento</b>: se uno non è attivo, non risponde o lo salti, passa al successivo.</p>
        <label class="chk"><input type="checkbox" id="csUsaX" ${c.usaChat ? 'checked' : ''}> <span><b>1 · Il tuo abbonamento</b> (chat assistita, gratis): l'app prepara la domanda, la incolli nella chat e riporti la risposta. Nessuna chiave da inserire.</span></label>
        <div class="field"><label for="csChat">Chat da usare</label><select id="csChat">${Object.entries(CHAT).map(([k, x]) => `<option value="${k}" ${c.chat === k ? 'selected' : ''}>${esc(x.nome)}</option>`).join('')}</select></div>
        <label class="chk"><input type="checkbox" id="csUsaG" ${c.usaGemini ? 'checked' : ''}> <span><b>2 · Google Gemini</b> (gratis, automatico): serve una chiave di aistudio.google.com.</span></label>
        <div class="field"><label for="csKeyG">Chiave API Gemini</label><input id="csKeyG" type="password" value="${esc(c.chiaveGemini)}" autocomplete="off" placeholder="incolla qui la chiave"></div>
        <div class="field"><label for="csModG">Modello Gemini (vuoto = il più recente disponibile, con ripiego automatico)</label><input id="csModG" value="${esc(c.modelloGemini)}" placeholder="${esc((LS.get('cs.gemLista', {}).m || [GEM_DEFAULT])[0])}"></div>
        <div class="note-box warn">Con la chiave <b>gratuita</b> Google può usare i testi inviati (anche i referti) per migliorare i suoi modelli.</div>
        <label class="chk"><input type="checkbox" id="csUsaC" ${c.usaClaude ? 'checked' : ''}> <span><b>3 · Claude API</b> (a pagamento, automatico): solo se inserisci una chiave di console.anthropic.com. È separata dall'abbonamento claude.ai: pochi centesimi a referto.</span></label>
        <div class="field"><label for="csKeyA">Chiave API Anthropic (facoltativa)</label><input id="csKeyA" type="password" value="${esc(c.chiaveAnthropic)}" autocomplete="off" placeholder="vuota = non usata"></div>
        <div class="field"><label for="csModA">Modello Claude API</label><select id="csModA">${ANT_MODELLI.map(([k, n]) => `<option value="${k}" ${c.modelloAnthropic === k ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></div>
        <label class="chk"><input type="checkbox" id="csCondividi" ${c.condividi !== false ? 'checked' : ''}> Usa le stesse impostazioni e chiavi su tutti i miei dispositivi (salvate nel file privato dell'app sul tuo Drive)</label>
        <p class="mu" style="margin:0" id="csOrdine">Ordine attivo: ${esc(nomeIA())}</p>
        <div class="row"><button class="btn" type="button" id="csSalvaIA">Salva e prova i motori automatici</button></div>
        <div class="op" id="csOpIA" hidden></div>
      </fieldset>
      <fieldset><legend>3 · Dati dall'artefatto claude.ai (una volta sola)</legend>
        <p class="mu" style="margin:0">Scegli la cartella <b>Migrazione\\Pacchetto</b> preparata sul PC: l'app carica gli originali nel tuo Drive e crea le schede. Le schede già presenti non vengono toccate, quindi puoi rilanciarla se si interrompe.</p>
        <div class="row"><label class="btn ${on ? 'sec' : 'sec'}" for="csInPac" ${on ? '' : 'aria-disabled="true" style="opacity:.45;pointer-events:none"'}>Scegli la cartella Pacchetto</label></div>
        ${on ? '' : '<p class="mu" style="margin:0">Prima accedi a Google (passo 1).</p>'}
        <input class="vh" type="file" id="csInPac" webkitdirectory multiple>
        <div class="op" id="csOpPac" hidden></div>
      </fieldset>`;
    C.dataset.on = on ? '1' : '0'; C.dataset.cid = clientId();
    wireSetup(); statoSetup();
  }
  // aggiorna solo gli indicatori, senza ridisegnare la card (non cancella avanzamenti ed esiti)
  function statoSetup() {
    const C = $('#cardSetup'); if (!C) return;
    const on = connesso();
    if (!C.firstElementChild || C.dataset.on !== (on ? '1' : '0') || C.dataset.cid !== clientId()) return renderSetup();
    const c = cfgIA();
    const passo = !clientId() || !on ? 1 : !iaPronta() ? 2 : 3;
    const set = (id, t, cl) => { const e = $('#' + id, C); if (e) { e.textContent = t; if (cl !== undefined) e.className = cl; } };
    set('csP1', '1 Google', passo > 1 ? 'done' : 'on'); set('csP2', '2 IA', passo > 2 ? 'done' : passo === 2 ? 'on' : ''); set('csP3', '3 Dati', passo === 3 ? 'on' : '');
    set('csStG', on ? '✓ collegato' : G.stato === 'scaduto' ? 'accesso scaduto (dura un\'ora): riaccedi' : G.stato === 'err' ? 'errore: ' + G.errore : 'non collegato');
    set('csStS', (SY.stato === 'sync' ? 'in corso…' : SY.stato === 'err' ? 'errore: ' + SY.errore : SY.ultimo ? 'ultima alle ' + new Date(SY.ultimo).toLocaleTimeString('it-IT') : 'non ancora eseguita') + (ST.queue.length ? ` · ${ST.queue.length} documenti in coda` : '') + (ST.scambio && ST.scambio.ricevuto ? ` · dall'artefatto: ${ST.scambio.n} aggiornamenti il ${new Date(ST.scambio.ricevuto).toLocaleString('it-IT')}` : ''));
    set('csStN', Object.entries(ST.docs).filter(([k, v]) => k.startsWith('visite/') && !v.x).length + ' su questo dispositivo');
    const lg = $('.pc-logo', C); if (lg) lg.classList.toggle('busy', SY.stato === 'sync');
  }
  function wireSetup() {
    const C = $('#cardSetup');
    $('#csSalvaClient', C) && $('#csSalvaClient', C).addEventListener('click', () => { const v = $('#csClient').value.trim(); if (v && !/\.apps\.googleusercontent\.com$/.test(v)) { alert('L\'ID client deve terminare con .apps.googleusercontent.com'); return; } LS.set('cs.clientId', v); renderSetup(); pill(); });
    $('#csAccedi', C).addEventListener('click', () => connesso() ? sincronizza(true).then(renderSetup) : accedi());
    $('#csEsci', C) && $('#csEsci', C).addEventListener('click', esci);
    $('#csSalvaIA', C).addEventListener('click', provaIA);
    $('#csInPac', C).addEventListener('change', e => { const f = [...e.target.files]; e.target.value = ''; importaPacchetto(f); });
  }
  async function provaIA() {
    const op = Op($('#csOpIA'));
    const c = { usaChat: $('#csUsaX').checked, chat: $('#csChat').value, usaGemini: $('#csUsaG').checked, chiaveGemini: $('#csKeyG').value.trim(), modelloGemini: $('#csModG').value.trim(), usaClaude: $('#csUsaC').checked, chiaveAnthropic: $('#csKeyA').value.trim(), modelloAnthropic: $('#csModA').value, condividi: $('#csCondividi').checked };
    op.start('Prova dei motori IA');
    salvaCfgIA(c);
    const o = $('#csOrdine'); if (o) o.textContent = 'Ordine attivo: ' + nomeIA();
    const auto = motori(c).filter(m => m !== 'chat');
    if (!motori(c).length) { op.err('nessun motore attivo: le schede andranno compilate a mano'); pill(); statoSetup(); return; }
    const esiti = []; let ok = 0;
    if (c.usaChat) esiti.push(`chat ${CHAT[c.chat].nome}: pronta`);
    for (let i = 0; i < auto.length; i++) {
      op.set(20 + 70 * i / Math.max(1, auto.length), `Provo ${NOMI[auto[i]]}…`);
      try { const r = await chiamaIA([{ role: 'user', content: 'Rispondi solo con la parola: pronto' }], { solo: auto[i] }); esiti.push(`${r.motore}: OK`); ok++; }
      catch (e) { esiti.push(`${NOMI[auto[i]]}: ${msgIA(e)}`); }
    }
    if (auto.length && !ok && !c.usaChat) op.err(esiti.join(' · '));
    else op.ok(esiti.join(' · ') || 'impostazioni salvate');
    pill(); statoSetup();
  }
  function msgIA(e) {
    const c = e && e.code;
    return ({ no_sample: 'nessun motore IA attivo.', rate_limited: (e && e.message) || 'limite di richieste raggiunto: riprova più tardi.', refused: 'ha rifiutato la richiesta.', empty_completion: 'risposta vuota.', invalid_json: 'risposta non leggibile.', cancelled: 'interrotto.', saltato: 'saltata da te.' })[c] || (e && e.message) || 'errore imprevisto';
  }

  /* ================= migrazione dal pacchetto ================= */
  async function importaPacchetto(files) {
    const op = Op($('#csOpPac'));
    op.start('Importazione dall\'artefatto claude.ai');
    try {
      if (!connesso()) throw { code: 'no_google' };
      const rel = f => String(f.webkitRelativePath || f.name).split('/').slice(1).join('/');
      const jf = files.find(f => /cartella-salute-migrazione\.json$/i.test(f.name));
      if (!jf) throw { message: 'nella cartella scelta non c\'è cartella-salute-migrazione.json: scegli la cartella «Pacchetto».' };
      const pac = JSON.parse(await jf.text());
      if (pac.schema !== 'cartella-salute-migrazione/1') throw { message: 'pacchetto di formato sconosciuto' };
      const mappa = new Map(files.map(f => [rel(f), f]));
      await idsDrive();
      const V = pac.visite || [];
      let fatte = 0, saltate = 0, caricati = 0, byte = 0, mancanti = 0;
      for (let i = 0; i < V.length; i++) {
        const v = clone(V[i]); const id = v.id; delete v.id;
        if (ST.docs['visite/' + id] && !ST.docs['visite/' + id].x) { saltate++; continue; }
        const al = [];
        for (const a of v.allegati || []) {
          if (a && a.file) {
            op.set(3 + 94 * i / V.length, `(${i + 1}/${V.length}) ${v.titolo || id}: carico ${a.nome}…`);
            let did = ST.importati[a.file];
            if (!did) {
              const f = mappa.get(a.file);
              if (!f) { mancanti++; const b = Object.assign({}, a); delete b.file; b.pc = b.pc || 'ESAMI'; al.push(b); continue; }
              const r = await caricaSuDrive(f, a.nome || f.name, a.tipo || f.type || 'application/octet-stream', ST.drive.orig);
              did = r.id; ST.importati[a.file] = did; caricati++; byte += f.size;
              idbPut('blob', did, f).catch(() => null);
            }
            const b = Object.assign({}, a, { id: did }); delete b.file; al.push(b);
          } else if (a) al.push(a);
        }
        v.allegati = al;
        ST.docs['visite/' + id] = { d: v, t: Date.now() }; ST.dirty = true; seq++; fatte++;
        if (fatte % 10 === 0) { salvaStato(); emetti(); }
      }
      if (pac.profilo && !(ST.docs['profilo/io'] && !ST.docs['profilo/io'].x)) { ST.docs['profilo/io'] = { d: pac.profilo, t: Date.now() }; ST.dirty = true; }
      for (const [k, d] of Object.entries(pac.config || {})) if (!ST.docs['config/' + k]) { ST.docs['config/' + k] = { d, t: Date.now() }; ST.dirty = true; }
      seq++; salvaStato(); emetti();
      op.set(97, 'Salvo le schede nel file dati su Drive…');
      const ok = await sincronizza(false);
      if (!ok) throw { message: 'schede importate su questo dispositivo ma non ancora salvate su Drive: ' + SY.errore };
      op.ok(`${fatte} schede importate, ${saltate} già presenti, ${caricati} originali caricati (${kb(byte)})${mancanti ? `, ${mancanti} file mancanti nel pacchetto (restano «sul PC»)` : ''}`);
    } catch (e) { op.err(msg(e)); salvaStato(); emetti(); }
  }

  /* ================= fotocamera su PC: webcam o telefono (QR) ================= */
  const mobile = () => /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) || (matchMedia && matchMedia('(pointer:coarse)').matches);
  let camStream = null, qrBase = 0;
  function chiudiCam() { if (camStream) camStream.getTracks().forEach(t => t.stop()); camStream = null; const m = $('#csCam'); if (m) m.hidden = true; document.body.style.overflow = ''; pollMs = 60000; poll(); }
  async function apriCam() {
    let m = $('#csCam');
    if (!m) {
      m = document.createElement('div'); m.id = 'csCam'; m.className = 'sheet'; m.setAttribute('role', 'dialog'); m.setAttribute('aria-label', 'Fotografa il referto');
      m.innerHTML = `<div class="sheet-bar"><div class="wrap"><button type="button" class="back" id="csCamX"><svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg>Indietro</button><span class="tt">Fotografa il referto</span></div></div>
        <div class="wrap body"><div class="op" id="csCamOp" hidden></div><div id="csCamBox"></div></div>`;
      document.body.appendChild(m);
      $('#csCamX').addEventListener('click', chiudiCam);
    }
    m.hidden = false; document.body.style.overflow = 'hidden';
    const box = $('#csCamBox');
    let cams = [];
    try { cams = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput'); } catch (e) { cams = []; }
    if (!cams.length || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return mostraQr(box, 'Questo PC non ha una webcam.');
    box.innerHTML = `<video id="csVid" autoplay playsinline muted style="width:100%;border-radius:12px;background:#000"></video>
      <div class="row">${cams.length > 1 ? `<select class="inp" id="csCamSel" style="flex:1 1 100%">${cams.map((c, i) => `<option value="${esc(c.deviceId)}">${esc(c.label || 'Fotocamera ' + (i + 1))}</option>`).join('')}</select>` : ''}
      <button class="btn" type="button" id="csScatta">Scatta</button><button class="btn sec" type="button" id="csUsaTel">Usa il telefono</button><label class="btn ghost" for="inFile">Scegli un file</label></div>`;
    const avvia = async dev => {
      if (camStream) camStream.getTracks().forEach(t => t.stop());
      try { camStream = await navigator.mediaDevices.getUserMedia({ video: dev ? { deviceId: { exact: dev }, width: { ideal: 2560 } } : { facingMode: 'environment', width: { ideal: 2560 } } }); $('#csVid').srcObject = camStream; }
      catch (e) { mostraQr(box, 'La webcam non è utilizzabile (' + (e.name === 'NotAllowedError' ? 'permesso negato' : e.message || e.name) + ').'); }
    };
    await avvia(cams.length > 1 ? cams[0].deviceId : '');
    $('#csCamSel') && $('#csCamSel').addEventListener('change', e => avvia(e.target.value));
    $('#csUsaTel').addEventListener('click', () => mostraQr(box, ''));
    $('#csScatta').addEventListener('click', () => {
      const v = $('#csVid'); if (!v || !v.videoWidth) return;
      const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight; c.getContext('2d').drawImage(v, 0, 0);
      c.toBlob(b => { if (!b) return; const f = new File([b], `foto-referto-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.jpg`, { type: 'image/jpeg' }); chiudiCam(); if (window.CS_suFile) window.CS_suFile([f]); }, 'image/jpeg', 0.9);
    });
  }
  async function mostraQr(box, motivo) {
    if (camStream) camStream.getTracks().forEach(t => t.stop()); camStream = null;
    const url = location.origin + location.pathname + '#aggiungi';
    box.innerHTML = `${motivo ? `<div class="note-box warn">${esc(motivo)}</div>` : ''}
      <div class="card" style="justify-items:center;text-align:center"><h3>Scatta dal telefono</h3><div id="csQr" style="background:#fff;padding:12px;border-radius:12px"></div>
      <p class="mu">Inquadra il codice con il telefono: si apre Cartella Salute su «Aggiungi». Scatta, controlla e salva: la scheda compare qui da sola (sincronizzazione ogni pochi secondi).</p>
      <p class="mu" style="overflow-wrap:anywhere">${esc(url)}</p><div class="op" id="csQrOp"></div><div id="csQrNuovi"></div>
      <label class="btn ghost" for="inFile">Oppure scegli un file dal PC</label></div>`;
    try {
      if (!window.QRCode) await new Promise((res, rej) => { const s = document.createElement('script'); s.src = QRJS; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
      new window.QRCode($('#csQr'), { text: url, width: 220, height: 220, correctLevel: window.QRCode.CorrectLevel.M });
    } catch (e) { $('#csQr').innerHTML = '<p class="mu">Codice QR non disponibile (connessione?): apri l\'indirizzo qui sotto dal telefono.</p>'; }
    qrBase = Object.keys(ST.docs).filter(k => k.startsWith('visite/') && !ST.docs[k].x).length;
    const o = $('#csQrOp'); o.className = 'op run'; o.innerHTML = '<div class="op-state">In attesa della foto dal telefono…</div>';
    if (!connesso()) o.innerHTML = '<div class="op-state">Per ricevere la scheda dal telefono accedi a Google su entrambi i dispositivi.</div>';
    pollMs = 4000; poll();
  }
  function controllaArrivi() {
    const box = $('#csQrNuovi'); if (!box || $('#csCam').hidden) return;
    const vis = Object.entries(ST.docs).filter(([k, v]) => k.startsWith('visite/') && !v.x && v.d);
    if (vis.length > qrBase) {
      const nuovi = vis.sort((a, b) => b[1].t - a[1].t).slice(0, vis.length - qrBase);
      box.innerHTML = nuovi.map(([k, v]) => `<div class="note-box ok">✓ Arrivato dal telefono: <b>${esc(v.d.titolo || 'esame')}</b> <button type="button" class="btn sec sm" data-apri="${esc(k.slice(7))}">Apri</button></div>`).join('');
      const o = $('#csQrOp'); if (o) { o.className = 'op ok'; o.innerHTML = '<div class="op-out">OK – scheda ricevuta</div>'; }
    }
  }
  document.addEventListener('click', e => {
    const l = e.target.closest('label[for="inCam"]');
    if (l && !mobile()) { e.preventDefault(); apriCam(); }
    if (e.target.closest('#csCam [data-apri]')) chiudiCam();
  }, true);

  /* ================= avvio ================= */
  const css = document.createElement('style');
  css.textContent = `#logo .lg-cross{transform-origin:20px 21.5px;animation:csPulse 3.2s ease-in-out infinite}
    @keyframes csPulse{0%,100%{transform:scale(1)}50%{transform:scale(1.18)}}
    #csBanner{border-radius:12px;padding:10px 12px;background:var(--warn-soft);border:1px solid var(--warn);font-size:.92rem;display:flex;gap:8px;flex-wrap:wrap;align-items:center}
    #csBanner[hidden]{display:none!important}`;
  document.head.appendChild(css);

  async function avvio() {
    try {
      const s = await idbGet('kv', 'stato');
      if (s) { ST.docs = s.docs || {}; ST.drive = s.drive || {}; ST.dirty = !!s.dirty; ST.queue = s.queue || []; ST.quota = s.quota || null; ST.importati = s.importati || {}; ST.scambio = s.scambio || null; }
    } catch (e) { console.warn('IndexedDB non disponibile', e); }
    ST.caricato = true; pronto(); _emetti(); pill(); renderSetup();
    if (connesso()) sincronizza(true);
    poll();
    if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(e => console.warn('sw', e));
  }
  const origEmetti = _emetti;
  window.CS = {
    VER, connesso, accedi, esci, sincronizza, meter, iaPronta, nomeIA, cfgIA, msg,
    blob: blobDi, pill, renderSetup, importaPacchetto,
    _stato: () => ST,
    drive: { cercaFile, cartellaDrive, caricaSuDrive, aggiornaFileDrive, scaricaDrive, cestinaDrive },
    descrArchivio: () => connesso() ? 'nel tuo Google Drive (privato) + copia su questo dispositivo' : 'su questo dispositivo; si sincronizza col tuo Drive quando accedi a Google',
    _dopoEmetti: () => { controllaArrivi(); statoSetup(); }
  };
  // dopo ogni aggiornamento dei dati: controllo arrivi dal telefono e aggiorno la card
  L.col.add(() => window.CS._dopoEmetti());
  void origEmetti;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', avvio); else avvio();
})();
