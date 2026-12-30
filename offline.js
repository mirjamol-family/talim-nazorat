/* Ta'lim & Nazorat: oflayn qatlam.
 * Sahifa Apps Script ichida ochilmagan bo'lsa (o'rnatilgan ilova / PWA), google.script.run o'rniga
 * shu fayl ishlaydi: so'rovlar fetch orqali Apps Script API'ga yuboriladi,
 *  - o'qish natijalari qurilmada (IndexedDB) saqlanadi va keyingi safar darhol ko'rsatiladi;
 *  - yozuvlar internet bo'lmasa navbatga tushadi va ulanganda Google Sheets'ga avtomatik yuboriladi.
 * Eski kod (google.script.run.withSuccessHandler(...).funksiya(...)) o'zgarishsiz ishlayveradi. */
(function () {
  'use strict';
  if (typeof google !== 'undefined' && google.script && google.script.run) return;   // Apps Script ichida: eski usul

  var CFG = window.APP_CONFIG || {};
  var LS = window.localStorage;
  var URL_KEY = 'tn_api_url';
  var MAX_CACHE = 400;

  // ---------------------------------------------------------------- sozlamalar
  var urlAsked = false;
  function validUrl(u) { return /^https:\/\/script\.google\.com\/.+\/exec$/.test(String(u || '').trim()); }
  function apiUrl() {
    if (validUrl(CFG.apiUrl)) return CFG.apiUrl.trim();
    var u = LS.getItem(URL_KEY) || '';
    if (validUrl(u)) return u;
    try { var q = new URLSearchParams(location.search).get('api'); if (validUrl(q)) { LS.setItem(URL_KEY, q.trim()); return q.trim(); } } catch (e) {}
    if (!urlAsked) {
      urlAsked = true;
      var p = '';
      try { p = window.prompt('Apps Script veb-ilova manzilini (…/exec) kiriting:', ''); } catch (e) {}
      if (validUrl(p)) { LS.setItem(URL_KEY, p.trim()); return p.trim(); }
    }
    return '';
  }

  // ---------------------------------------------------------------- IndexedDB (bo'lmasa xotirada)
  var mem = { cache: {}, outbox: [], meta: {} }, memSeq = 0, dbp = null;
  function openDb() {
    if (dbp) return dbp;
    dbp = new Promise(function (res) {
      try {
        if (!window.indexedDB) return res(null);
        var rq = indexedDB.open('tn-offline', 1);
        rq.onupgradeneeded = function () {
          var d = rq.result;
          d.createObjectStore('cache', { keyPath: 'key' });
          d.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true });
          d.createObjectStore('meta', { keyPath: 'k' });
        };
        rq.onsuccess = function () { res(rq.result); };
        rq.onerror = function () { res(null); };
        rq.onblocked = function () { res(null); };
      } catch (e) { res(null); }
    });
    return dbp;
  }
  function memOp(store, fn) { return Promise.resolve(fn(memStore(store))); }
  function memStore(store) {
    var keyOf = store === 'cache' ? 'key' : (store === 'meta' ? 'k' : 'seq');
    return {
      put: function (v) { if (store === 'outbox') { if (!v.seq) v.seq = ++memSeq; mem.outbox = mem.outbox.filter(function (x) { return x.seq !== v.seq; }); mem.outbox.push(v); mem.outbox.sort(function (a, b) { return a.seq - b.seq; }); } else mem[store][v[keyOf]] = v; return { result: v[keyOf] }; },
      add: function (v) { return this.put(v); },
      get: function (k) { return { result: store === 'outbox' ? mem.outbox.filter(function (x) { return x.seq === k; })[0] : mem[store][k] }; },
      delete: function (k) { if (store === 'outbox') mem.outbox = mem.outbox.filter(function (x) { return x.seq !== k; }); else delete mem[store][k]; return {}; },
      getAll: function () { return { result: store === 'outbox' ? mem.outbox.slice() : Object.keys(mem[store]).map(function (k) { return mem[store][k]; }) }; },
      clear: function () { if (store === 'outbox') mem.outbox = []; else mem[store] = {}; return {}; }
    };
  }
  function reqP(store, mode, fn) {   // so'rov natijasini kutadi
    return openDb().then(function (d) {
      if (!d) return memOp(store, function (s) { return fn(s).result; });
      return new Promise(function (res, rej) {
        var t = d.transaction(store, mode), r;
        try { r = fn(t.objectStore(store)); } catch (e) { rej(e); return; }
        t.oncomplete = function () { res(r && r.result); };
        t.onerror = t.onabort = function () { rej(t.error); };
      });
    });
  }
  var idb = {
    get: function (s, k) { return reqP(s, 'readonly', function (o) { return o.get(k); }); },
    put: function (s, v) { return reqP(s, 'readwrite', function (o) { return o.put(v); }); },
    del: function (s, k) { return reqP(s, 'readwrite', function (o) { return o.delete(k); }); },
    all: function (s) { return reqP(s, 'readonly', function (o) { return o.getAll(); }).then(function (a) { return a || []; }); },
    clear: function (s) { return reqP(s, 'readwrite', function (o) { return o.clear(); }); }
  };

  // ---------------------------------------------------------------- holat
  var st = { gen: 0, offline: false, flushing: false, pending: 0, lastSync: 0, failed: [], authPause: false, epoch: 0, ready: false };
  try { st.failed = JSON.parse(LS.getItem('tn_failed') || '[]'); } catch (e) { st.failed = []; }
  var NESTED = 0;                      // qayta yetkazilgan (yangilangan) natija ichida chaqirilgan o'qishlar tarmoqdan olinadi: tsikl bo'lmasin
  var ready = Promise.all([idb.all('outbox'), idb.get('meta', 'epoch'), idb.get('meta', 'lastSync')]).then(function (r) {
    st.pending = r[0].length; st.epoch = (r[1] && r[1].v) || 0; st.lastSync = (r[2] && r[2].v) || 0; st.ready = true;
    return idb.all('cache').then(function (c) {
      if (c.length > MAX_CACHE) {
        c.sort(function (a, b) { return a.ts - b.ts; });
        return Promise.all(c.slice(0, c.length - MAX_CACHE + 50).map(function (e) { return idb.del('cache', e.key); }));
      }
    });
  }).then(function () { render(); });

  // ---------------------------------------------------------------- tasniflash
  var LABELS = {
    claimScheduleLog: 'Dars belgisi', updateScheduleLog: 'Dars holati', markRoutineBlock: 'Kun tartibi belgisi', saveRoutineCheckin: 'Kun yakuni',
    saveRoutinePlan: 'Mening rejam', resetRoutineDatePlan: 'Sana rejasini qaytarish', saveRoutinePriorities: 'Ertangi 3 ish', toggleRoutinePriority: '3 ish belgisi',
    saveRoutineReview: 'Haftalik sarhisob', setRoutineException: 'Istisno kun', removeRoutineException: 'Istisno kunni olib tashlash', approveRoutineBlock: 'Tasdiq',
    decideRoutinePlan: 'Reja qarori', setScheduleUnlocks: 'Ruxsat belgisi', logFocusSession: 'Fokus sessiya', logVocabExercise: 'Lug‘at mashqi', markGoalSession: 'Maqsad belgisi', saveNote: 'Eslatma', deleteNote: 'Eslatmani o‘chirish', logoutRoleSession: 'Chiqish'
  };
  var QUEUE_OK = {};  Object.keys(LABELS).forEach(function (k) { QUEUE_OK[k] = true; });
  var NETFIRST = { getAIAnalysisAndRecommendations: 1, getVocabAIAnalysis: 1, getMnemonicStoryForChild: 1, getChildGrowthMotivation: 1, getChildVocabSessionWords: 1 };
  var NOCACHE_READ = { getServerTime: 1 };

  // ---------------------------------------------------------------- yordamchilar
  function uuid() {
    try { if (crypto.randomUUID) return crypto.randomUUID(); } catch (e) {}
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) { var r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); });
  }
  function cid() { return 'rtb_c' + uuid().replace(/-/g, '').slice(0, 14); }
  function hash(s) { s = String(s || ''); var h = 5381; for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); }
  function netErr(msg, cfg) { var e = new Error(msg); e.net = !cfg; e.cfg = !!cfg; return e; }
  function tokenKind(t) {
    t = String(t || '');
    if (!t) return '';
    var a = LS.getItem('edu_admin_token') || '', tu = LS.getItem('edu_tutor_token') || '';
    return t === a ? 'admin' : (t === tu ? 'tutor' : '');
  }
  function tokenFor(kind) { return kind === 'admin' ? (LS.getItem('edu_admin_token') || '') : (kind === 'tutor' ? (LS.getItem('edu_tutor_token') || '') : ''); }
  function nowStr() { var d = new Date(), p = function (n) { return String(n).padStart(2, '0'); }; return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()); }
  function deliver(f, v, nest) { if (!f) return; if (nest) NESTED++; try { f(v); } finally { if (nest) NESTED--; } }
  function same(a, b) { try { return JSON.stringify(a) === JSON.stringify(b); } catch (e) { return false; } }

  // ---------------------------------------------------------------- tarmoq
  function post(body, ms) {
    var url = apiUrl();
    if (!url) { cfgWarnUrl(); return Promise.reject(netErr('Server manzili kiritilmagan', true)); }
    if (navigator.onLine === false) return Promise.reject(netErr('Internet yo‘q'));
    var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null, to = ctl ? setTimeout(function () { ctl.abort(); }, ms || 25000) : 0;
    return fetch(url, { method: 'POST', body: JSON.stringify(body), signal: ctl ? ctl.signal : undefined, redirect: 'follow', credentials: 'omit' })
      .then(function (r) { clearTimeout(to); if (!r.ok) throw netErr('Server javobi: ' + r.status); return r.text(); }, function (e) { clearTimeout(to); throw netErr(e && e.message || 'Tarmoq xatosi'); })
      .then(function (txt) {
        var j; try { j = JSON.parse(txt); } catch (e) { cfgWarn(); throw netErr('Server javobi noto‘g‘ri. Apps Script “Anyone” ruxsati bilan va yangi versiya sifatida e’lon qilinganini tekshiring.', true); }
        setOffline(false);
        return j;
      }, function (e) { if (e && (e.net || e.cfg)) { if (e.net) setOffline(true); } throw e; });
  }
  function cfgWarnUrl() { if (Date.now() - (cfgAt || 0) < 15000) return; cfgAt = Date.now(); toast('⚠️ Server manzili kiritilmagan. Pastdagi “⚙️ Server manzili” orqali yoki ilovani ?api=… havola bilan oching.', true); }
  var cfgAt = 0;
  function cfgWarn() { if (Date.now() - cfgAt < 15000) return; cfgAt = Date.now(); toast('⚠️ Server javobi noto‘g‘ri. Apps Script: “Who has access: Anyone” va yangi versiya (New version) e’lon qilinganini tekshiring.', true); }
  function setOffline(v) { if (st.offline !== v) { st.offline = v; render(); if (!v) kickFlush(); } }

  // ---------------------------------------------------------------- o'qish (keshlash)
  function readKey(fn, base, tok) { return fn + '|' + JSON.stringify(base) + '|' + hash(tok); }
  function localToday() { var d = new Date(), p = function (n) { return String(n).padStart(2, '0'); }; return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()); }
  function localMonday() { var d = new Date(), k = (d.getDay() + 6) % 7; d.setDate(d.getDate() - k); var p = function (n) { return String(n).padStart(2, '0'); }; return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()); }
  function doRead(fn, args, ok, fail) {
    if (fn === 'getRoutineDay' && args.length > 2 && (args[1] === '' || args[1] == null)) { args = args.slice(); args[1] = localToday(); }   // "bugun" aniq sana sifatida saqlanadi
    if (fn === 'getRoutineReview' && args.length > 2 && (args[1] === '' || args[1] == null)) { args = args.slice(); args[1] = localMonday(); }  // "shu hafta" = shu haftaning dushanbasi
    var tok = args.length ? args[args.length - 1] : '', base = args.slice(0, -1), key = readKey(fn, base, tok);
    var netFirst = !!NETFIRST[fn], noCache = !!NOCACHE_READ[fn], nested = NESTED > 0, gen = st.gen;
    ready.then(function () { return noCache ? null : idb.get('cache', key); }).then(function (ent) {
      var fresh = ent && ent.epoch === st.epoch;
      function store(data) { if (gen === st.gen && !noCache && !(data && data.success === false)) idb.put('cache', { key: key, fn: fn, args: base, data: data, ts: Date.now(), epoch: st.epoch }); }
      function fromNet(then) {
        return post({ fn: fn, args: args }, 25000).then(function (j) {
          if (!j.ok) { var e = new Error(j.error || 'Xatolik'); throw e; }
          return j.result;
        }).then(then);
      }
      // 1) navbatda yuborilmagan yozuvlar bor: tarmoq eski holatni qaytaradi, shuning uchun qurilmadagi (yangilangan) nusxa ko'rsatiladi
      if (ent && st.pending > 0) { deliver(ok, ent.data); return; }
      // 2) yangi nusxa bor: darhol ko'rsatiladi, fonda yangilanadi
      if (ent && fresh && !netFirst && !nested) {
        deliver(ok, ent.data);
        if (st.offline || navigator.onLine === false) return;
        fromNet(function (data) { if (st.pending > 0) return; if (!same(data, ent.data)) { store(data); deliver(ok, data, true); } else if (gen === st.gen) idb.put('cache', { key: key, fn: fn, args: base, data: ent.data, ts: Date.now(), epoch: st.epoch }); })
          .catch(function () { /* fonda yangilab bo'lmadi: ko'rsatilgan nusxa qoladi */ });
        return;
      }
      // 3) tarmoqdan; bo'lmasa (aloqa yo'q) qurilmadagi nusxa
      fromNet(function (data) { store(data); deliver(ok, data); }).catch(function (e) {
        if (e && (e.net) && ent) { deliver(ok, ent.data); return; }
        if (e && e.net) e = new Error('Internet yo‘q va bu ma’lumot qurilmada saqlanmagan. Internetga ulanib qayta urining.');
        if (fail) fail(e); else console.error(e);
      });
    }).catch(function (e) { if (fail) fail(e); else console.error(e); });
  }

  // ---------------------------------------------------------------- qurilmadagi nusxani darhol yangilash (yozuv navbatga tushganda)
  function updateCache(fn, match, mutate) {
    return idb.all('cache').then(function (all) {
      var n = 0, jobs = [];
      all.forEach(function (e) {
        if (e.fn !== fn || !match(e.args)) return;
        try { mutate(e.data, e.args); n++; jobs.push(idb.put('cache', e)); } catch (x) {}
      });
      return Promise.all(jobs).then(function () { return n; });
    });
  }
  function datesOf(v) { return Array.isArray(v) ? v : [v]; }
  function sortBlocks(a) { return a.sort(function (x, y) { return x.start < y.start ? -1 : (x.start > y.start ? 1 : 0); }); }
  var PATCH = {
    claimScheduleLog: function (a) {            // [userId, scheduleId, date, claim]
      return updateCache('getScheduleLogs', function (ea) { return String(ea[0]) === String(a[0]) && datesOf(ea[1]).indexOf(a[2]) > -1; }, function (d, ea) {
        var k = a[1] + '_' + a[2], e = d[k] || { status: 'Kutilmoqda', note: '', updated_at: '', date: a[2] };
        e.claim = a[3] || ''; e.claim_at = a[3] ? nowStr() : ''; d[k] = e;
        if (datesOf(ea[1]).length === 1) d[a[1]] = e;
      });
    },
    updateScheduleLog: function (a) {           // [userId, scheduleId, date, status, note]
      return updateCache('getScheduleLogs', function (ea) { return String(ea[0]) === String(a[0]) && datesOf(ea[1]).indexOf(a[2]) > -1; }, function (d, ea) {
        var k = a[1] + '_' + a[2], e = d[k] || { status: 'Kutilmoqda', note: '', updated_at: '', date: a[2], claim: '', claim_at: '' };
        e.status = a[3]; e.note = a[4] || ''; d[k] = e;
        if (datesOf(ea[1]).length === 1) d[a[1]] = e;
      });
    },
    markRoutineBlock: function (a) {            // [userId, blockId, date, status, reason, note]
      return updateCache('getRoutineDay', function (ea) { return String(ea[0]) === String(a[0]) && ea[1] === a[2]; }, function (d) {
        (d.items || []).forEach(function (it) { if (it.type === 'block' && it.id === a[1]) { it.status = a[3]; it.reason = a[4] || ''; it.note = a[5] || ''; it.by = 'child'; it.approved = false; } });
      });
    },
    saveNote: function (a) {                    // [owner, note]
      return updateCache('getNotes', function (ea) { return String(ea[0]) === String(a[0]); }, function (d) {
        var n = a[1] || {}, list = d.notes || (d.notes = []), cur = list.filter(function (x) { return x.id === n.id; })[0];
        if (!cur) { cur = { id: n.id }; list.push(cur); }
        cur.title = String(n.title || '').slice(0, 120); cur.kind = n.kind === 'list' ? 'list' : 'text';
        cur.body = cur.kind === 'list' ? '' : String(n.body || ''); cur.items = cur.kind === 'list' ? (n.items || []) : [];
        cur.pinned = !!n.pinned; cur.updated = Date.now();
        list.sort(function (x, y) { return (y.pinned ? 1 : 0) - (x.pinned ? 1 : 0) || y.updated - x.updated; });
      });
    },
    deleteNote: function (a) {                  // [owner, noteId]
      return updateCache('getNotes', function (ea) { return String(ea[0]) === String(a[0]); }, function (d) {
        d.notes = (d.notes || []).filter(function (x) { return x.id !== a[1]; });
      });
    },
    markGoalSession: function (a) {             // [owner, goalId, date, value, note]
      var val = (a[3] === '' || a[3] == null) ? '' : Number(a[3]);
      var jobs = [updateCache('getRoutineDay', function (ea) { return String(ea[0]) === String(a[0]) && ea[1] === a[2]; }, function (d) {
        (d.items || []).forEach(function (it) { if (it.type === 'goal' && it.id === a[1]) it.value = val; });
        (d.goal_review || []).forEach(function (e) { if (e.id === a[1]) e.value = val; });
      })];
      jobs.push(updateCache('getGoals', function (ea) { return String(ea[0]) === String(a[0]); }, function (d) {
        if (d.today !== a[2]) throw new Error('mos emas');
        var item = (d.today_items || []).filter(function (i) { return i.id === a[1]; })[0];
        var g = (d.goals || []).filter(function (x) { return x.id === a[1]; })[0];
        if (!item || !g) throw new Error('mos emas');
        var part = function (v) { return v === '' ? 0 : (v >= 100 ? 1 : (v >= 50 ? 0.5 : 0)); };
        g.sessions = Math.max(0, g.sessions - part(item.value) + part(val)); item.value = val;
        var by = {}, kids = {}; d.goals.forEach(function (x) { by[x.id] = x; kids[x.id] = []; });
        d.goals.forEach(function (x) { if (x.parent_id && by[x.parent_id]) kids[x.parent_id].push(x); });
        var calc = function (x, n) {
          if (kids[x.id].length && n < 12) { var sw = 0, sp = 0; kids[x.id].forEach(function (k) { sw += k.weight; sp += k.weight * calc(k, n + 1); }); x.pct = Math.round((sw ? sp / sw : 0) * 10) / 10; return x.pct; }
          x.pct = Math.round((x.done_manual ? 100 : Math.min(100, x.sessions * 100 / x.target)) * 10) / 10; return x.pct;
        };
        d.goals.forEach(function (x) { if (!x.parent_id || !by[x.parent_id]) calc(x, 0); });
      }));
      return Promise.all(jobs).then(function (r) { return r.reduce(function (s, x) { return s + x; }, 0); });
    },
    saveRoutineCheckin: function (a) {          // [userId, date, mood, note]
      return updateCache('getRoutineDay', function (ea) { return String(ea[0]) === String(a[0]) && ea[1] === a[1]; }, function (d) { d.checkin = { mood: a[2], note: a[3] || '' }; });
    },
    toggleRoutinePriority: function (a) {       // [userId, date, pos, done]
      return updateCache('getRoutineDay', function (ea) { return String(ea[0]) === String(a[0]) && ea[1] === a[1]; }, function (d) {
        (d.priorities || []).forEach(function (p) { if (String(p.pos) === String(a[2])) p.done = !!a[3]; });
      });
    },
    saveRoutinePriorities: function (a) {       // [userId, date, matnlar[]]
      var mk = function (old, d) { return (a[2] || []).map(function (t, i) {
        var obj = t && typeof t === 'object', txt = String(obj ? t.text : t || '').trim(), gid = obj ? String(t.goal_id || '') : '';
        var o = (old || []).filter(function (p) { return String(p.pos) === String(i + 1); })[0];
        var r = { pos: i + 1, text: txt, done: o && o.text === txt ? !!o.done : false };
        var go = gid ? (d.goal_options || []).filter(function (x) { return x.id === gid; })[0] : null;
        if (go) { r.goal_id = gid; r.goal_path = go.path; } else if (gid && o && o.goal_id === gid) { r.goal_id = gid; r.goal_path = o.goal_path; }
        return r; }).filter(function (p) { return p.text; }); };
      return updateCache('getRoutineDay', function (ea) { return String(ea[0]) === String(a[0]); }, function (d) {
        var hit = false;
        if (d.date === a[1]) { d.priorities = mk(d.priorities, d); hit = true; }
        if (d.tomorrow && d.tomorrow.date === a[1]) { d.tomorrow.items = mk(d.tomorrow.items, d); hit = true; }
        if (!hit) throw new Error('mos emas');
      });
    },
    saveRoutinePlan: function (a) {             // [userId, scope, blocks, submit]; bloklarga id oldindan berilgan (prep)
      var isDate = /^\d{4}-\d{2}-\d{2}$/.test(a[1]), status = a[3] === true ? 'submitted' : 'draft';
      var blocks = (a[2] || []).map(function (b) { return { id: b.id, start: b.start, end: b.end, title: b.title, zone: b.zone, kind: b.kind, if_then: b.ifThen || '', needs_check: !!b.needsCheck, locked: !!b.locked, plan_note: b.planNote || '', created_by: 'child', logged: false }; });
      var jobs = [];
      jobs.push(updateCache('getRoutinePlanView', function (ea) { return String(ea[0]) === String(a[0]) && ea[1] === a[1]; }, function (d) {
        d.blocks = sortBlocks(blocks.slice()); d.own = true; d.inherited_from = '';
        d.plan = Object.assign({}, d.plan, { status: status, updated_at: nowStr() });
      }));
      jobs.push(updateCache('getRoutinePlanStatuses', function (ea) { return String(ea[0]) === String(a[0]); }, function (d) {
        d.statuses = d.statuses || {}; d.statuses[a[1]] = Object.assign({}, d.statuses[a[1]], { status: status, updated_at: nowStr() });
        if (isDate) { d.dates = d.dates || []; if (d.dates.indexOf(a[1]) < 0) d.dates.push(a[1]); d.dates.sort(); } else { d.own = d.own || {}; d.own[a[1]] = true; }
      }));
      if (isDate) jobs.push(updateCache('getRoutineDay', function (ea) { return String(ea[0]) === String(a[0]) && ea[1] === a[1]; }, function (d) {
        var lessons = (d.items || []).filter(function (it) { return it.type !== 'block'; });
        var bl = sortBlocks(blocks.slice()).map(function (b) { return Object.assign({ type: 'block', status: '', reason: '', note: '', by: '', approved: false, tutor_note: '', updated_at: '' }, b); });
        d.items = bl.concat(lessons).sort(function (x, y) { return x.start < y.start ? -1 : (x.start > y.start ? 1 : 0); });
        d.plan = { scope: a[1], own: true, info: Object.assign({}, d.plan && d.plan.info, { status: status }) };
      }));
      return Promise.all(jobs).then(function (r) { return r.reduce(function (s, x) { return s + x; }, 0); });
    }
  };
  var PREP = {
    saveRoutinePlan: function (args) {          // id'siz bloklarga mijoz id beradi: navbat takrorlansa ham blok ikkilanmaydi
      var a = args.slice();
      a[2] = (a[2] || []).map(function (b) { return b && !b.id ? Object.assign({}, b, { id: cid() }) : b; });
      return a;
    }
  };

  // ---------------------------------------------------------------- yozish (navbat)
  function synthetic(fn) { return { success: true, queued: true, offline: true }; }
  function enqueue(op) { return idb.put('outbox', op).then(function () { st.pending++; render(); }); }
  function doWrite(fn, args, ok, fail) {
    var raw = fn === 'logoutRoleSession';
    var op = { opId: uuid(), fn: fn, args: PREP[fn] ? PREP[fn](args) : args.slice(), tokKind: raw ? '' : tokenKind(args[args.length - 1]), raw: raw, ts: Date.now(), tries: 0 };
    ready.then(function () {
      var patch = PATCH[fn] ? PATCH[fn](op.args.slice(0, -1)) : Promise.resolve(0);
      return patch.catch(function () { return 0; });
    }).then(function (patched) {
      var offline = st.offline || navigator.onLine === false;
      function queued() { return enqueue(op).then(function () { toast(offline || st.offline ? '📴 Oflayn: o‘zgarish qurilmada saqlandi. Internet kelganda yuboriladi.' : '⏳ Saqlandi, yuborilmoqda…'); deliver(ok, synthetic(fn)); kickFlush(); }); }
      if (offline || st.pending > 0 || patched > 0) return queued();          // qurilmada yangilangan yoki tartib saqlanishi kerak: navbat orqali
      return post({ fn: fn, args: op.args, opId: op.opId }, 30000).then(function (j) {
        if (!j.ok) throw new Error(j.error || 'Xatolik');
        st.epoch++; idb.put('meta', { k: 'epoch', v: st.epoch }); markSynced();
        deliver(ok, j.result);
      }, function (e) { if (e && e.net) return queued(); throw e; });
    }).catch(function (e) { if (fail) fail(e); else console.error(e); });
  }

  // ---------------------------------------------------------------- yuborish
  var flushTimer = 0;
  function dbg() { if (window.__TN_DEBUG) console.log.apply(console, ['[tn]'].concat([].slice.call(arguments))); }
  function kickFlush() { dbg('kick'); clearTimeout(flushTimer); flushTimer = setTimeout(flush, 150); }
  function markSynced() { st.lastSync = Date.now(); idb.put('meta', { k: 'lastSync', v: st.lastSync }); render(); }
  function flush() {
    dbg('flush?', st.flushing, st.ready, navigator.onLine);
    if (st.flushing || !st.ready) return;
    if (navigator.onLine === false) return;
    st.flushing = true; render();
    var done = 0, bad = [], netFail = false;
    (function next() {
      idb.all('outbox').then(function (items) {
        st.pending = items.length;
        if (!items.length) return finish();
        var it = items[0], args = it.args.slice();
        if (!it.raw && args.length) args[args.length - 1] = tokenFor(it.tokKind);
        if (it.tokKind && !args[args.length - 1]) { st.authPause = true; return finish(); }        // sessiya yo'q: qayta kirilgach yuboriladi
        dbg('post', it.fn, it.seq);
        post({ fn: it.fn, args: args, opId: it.opId }, 30000).then(function (j) {
          dbg('resp', JSON.stringify(j).slice(0, 80));
          if (!j.ok) {
            if (/Ruxsat yo'q/.test(j.error || '')) { st.authPause = true; return finish(); }
            it.tries = (it.tries || 0) + 1;
            if (/lock|band|timeout|vaqt/i.test(j.error || '') && it.tries < 5) { return idb.put('outbox', it).then(finish); }
            bad.push({ fn: it.fn, error: j.error || 'Xatolik' });
          } else if (j.result && j.result.success === false) bad.push({ fn: it.fn, error: j.result.error || 'Rad etildi' });
          else done++;
          st.authPause = false;
          return idb.del('outbox', it.seq).then(next);
        }, function (e) { dbg('err', e && e.message); if (e && e.net) { netFail = true; return finish(); } bad.push({ fn: it.fn, error: e.message }); return idb.del('outbox', it.seq).then(next); });
      }).catch(finish);
    })();
    function finish() {
      idb.all('outbox').then(function (items) {
        st.pending = items.length; st.flushing = false;
        if (done || bad.length) { st.epoch++; idb.put('meta', { k: 'epoch', v: st.epoch }); markSynced(); }
        if (done) st.retryN = 0;
        if (netFail && st.pending) { st.retryN = (st.retryN || 0) + 1; setTimeout(kickFlush, Math.min(30000, 2000 * Math.pow(2, st.retryN - 1))); }   // 2s, 4s, 8s, ... 30s
        if (bad.length) { st.failed = st.failed.concat(bad.map(function (b) { return { label: LABELS[b.fn] || b.fn, error: b.error, t: Date.now() }; })).slice(-20); try { LS.setItem('tn_failed', JSON.stringify(st.failed)); } catch (e) {} }
        if (done && !st.pending) toast('✅ ' + done + ' ta o‘zgarish Google Sheets’ga yuborildi.');
        if (bad.length) toast('⚠️ ' + bad.length + ' ta o‘zgarish qabul qilinmadi: ' + (bad[0].error || ''), true);
        if (st.authPause && st.pending) toast('🔒 Yuborilmagan o‘zgarishlar bor. Qayta kiring, ular avtomatik yuboriladi.', true);
        render();
        if (done || bad.length) { try { window.dispatchEvent(new CustomEvent('tn-synced', { detail: { done: done, failed: bad.length } })); } catch (e) {} }
      });
    }
  }

  // ---------------------------------------------------------------- google.script.run o'rniga
  function call(fn, args, ok, fail) {
    if (fn === 'checkSessionToken') {      // internetsiz ochilganda saqlangan sessiya buzilmasin
      ready.then(function () { return post({ fn: fn, args: args }, 15000); }).then(function (j) { if (!j.ok) throw new Error(j.error); deliver(ok, j.result); },
        function (e) { if (e && e.net) deliver(ok, { valid: true, role: tokenKind(args[0]) || 'tutor', offline: true }); else if (fail) fail(e); });
      return;
    }
    if (/^get[A-Z]/.test(fn)) return doRead(fn, args, ok, fail);
    if (QUEUE_OK[fn]) return doWrite(fn, args, ok, fail);
    // boshqa amallar (kirish, sozlamalar, to'lovlar, rasm yuklash...): faqat internet bilan, javob kutiladi
    ready.then(function () { return post({ fn: fn, args: args, opId: uuid() }, 40000); }).then(function (j) {
      if (!j.ok) throw new Error(j.error || 'Xatolik');
      if (!/^(loginByPin|verifyRolePin|suggestFreePin)$/.test(fn)) { st.epoch++; idb.put('meta', { k: 'epoch', v: st.epoch }); }
      if (fn === 'loginByPin' || fn === 'verifyRolePin') { kickFlush(); }
      deliver(ok, j.result);
    }).catch(function (e) {
      if (e && e.net) e = new Error('Bu amal uchun internet kerak. Internetga ulanib qayta urining.');
      if (fail) fail(e); else console.error(e);
    });
  }
  function runner(ok, fail) {
    return new Proxy({}, {
      get: function (_, name) {
        if (name === 'withSuccessHandler') return function (f) { return runner(f, fail); };
        if (name === 'withFailureHandler') return function (f) { return runner(ok, f); };
        if (name === 'withUserObject') return function () { return runner(ok, fail); };
        if (typeof name !== 'string' || name === 'then') return undefined;
        return function () { call(name, Array.prototype.slice.call(arguments), ok, fail); };
      }
    });
  }
  window.google = { script: { run: runner(null, null) } };

  // chiqishda qurilmadagi nusxalar tozalanadi (umumiy kompyuterda boshqa foydalanuvchi ko'rmasligi uchun); yuborilmagan yozuvlar saqlanadi
  function clearCache() { st.gen++; return idb.clear('cache'); }

  // ---------------------------------------------------------------- ko'rinish: holat belgisi va oyna
  var css = '#tnPill{position:fixed;left:12px;bottom:84px;z-index:1900;border:0;border-radius:999px;padding:7px 13px;font:600 13px/1.2 "Plus Jakarta Sans",system-ui,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.2);cursor:pointer;display:none}' +
    '@media(min-width:992px){#tnPill{bottom:16px}}' +
    '#tnPill.on{background:rgba(255,255,255,.88);border:1px solid #bbf7d0;padding:3px 7px;font-size:11px;opacity:.75}#tnPill.off{background:#fff7ed;color:#9a3412;border:1px solid #fdba74}#tnPill.pend{background:#eff6ff;color:#1d4ed8;border:1px solid #93c5fd}#tnPill.bad{background:#fef2f2;color:#b91c1c;border:1px solid #fca5a5}' +
    '#tnPanel{position:fixed;left:12px;bottom:130px;z-index:1901;width:min(340px,calc(100vw - 24px));background:#fff;color:#1e293b;border-radius:14px;box-shadow:0 10px 34px rgba(0,0,0,.28);padding:14px;display:none;font:14px/1.4 "Plus Jakarta Sans",system-ui,sans-serif}' +
    '@media(min-width:992px){#tnPanel{bottom:60px}}' +
    '#tnPanel h6{margin:0 0 8px;font-size:15px}#tnPanel .r{margin:6px 0;color:#475569}#tnPanel button{border:1px solid #cbd5e1;background:#f8fafc;border-radius:9px;padding:7px 11px;margin:4px 6px 0 0;font:600 13px inherit;cursor:pointer}#tnPanel button.p{background:#2563eb;color:#fff;border-color:#2563eb}' +
    '#tnToast{position:fixed;left:50%;transform:translateX(-50%);top:12px;z-index:2100;max-width:92vw;background:#1e293b;color:#fff;border-radius:12px;padding:10px 16px;font:600 13px/1.35 "Plus Jakarta Sans",system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.3);display:none;text-align:center}#tnToast.e{background:#991b1b}' +
    '#tnInstall{position:fixed;right:12px;bottom:84px;z-index:1890;background:#fff;border:1px solid #c7d2fe;border-radius:14px;padding:10px 12px;box-shadow:0 8px 24px rgba(0,0,0,.18);display:none;font:600 13px/1.3 "Plus Jakarta Sans",system-ui,sans-serif;color:#1e293b;max-width:260px}#tnInstall button{margin-top:6px;margin-right:6px;border-radius:9px;padding:6px 11px;font:600 13px inherit;cursor:pointer;border:1px solid #cbd5e1;background:#f8fafc}#tnInstall button.p{background:#2563eb;color:#fff;border-color:#2563eb}' +
    '@media(min-width:992px){#tnInstall{bottom:16px}}';
  function el(id, tag) { var e = document.getElementById(id); if (!e) { e = document.createElement(tag || 'div'); e.id = id; document.body.appendChild(e); } return e; }
  function fmtT(t) { if (!t) return '—'; var d = new Date(t), p = function (n) { return String(n).padStart(2, '0'); }; return p(d.getHours()) + ':' + p(d.getMinutes()); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function render() {
    if (!document.body) return;
    var pill = el('tnPill', 'button'), bad = st.failed.length;
    var cls = '', txt = '';
    if (st.offline || navigator.onLine === false) { cls = 'off'; txt = '📴 Oflayn' + (st.pending ? ' · ' + st.pending : ''); }
    else if (st.pending || st.flushing) { cls = 'pend'; txt = (st.flushing ? '🔄 Yuborilmoqda' : '⏳ Yuborilmagan') + (st.pending ? ': ' + st.pending : ''); }
    else if (bad) { cls = 'bad'; txt = '⚠️ ' + bad + ' ta rad etildi'; }
    else { cls = 'on'; txt = '🟢'; }
    pill.className = cls; pill.textContent = txt; pill.style.display = txt ? 'block' : 'none';
    pill.onclick = function () { var p = el('tnPanel'); p.style.display = p.style.display === 'block' ? 'none' : 'block'; render(); };
    var p = document.getElementById('tnPanel');
    if (p && p.style.display === 'block') {
      var online = !(st.offline || navigator.onLine === false);
      p.innerHTML = '<h6>' + (online ? '🟢 Onlayn' : '🟠 Oflayn') + '</h6>' +
        '<div class="r">' + (online ? 'Ma’lumotlar Google Sheets bilan sinxronlanadi.' : 'O‘zgarishlar qurilmada saqlanmoqda. Internet kelganda avtomatik yuboriladi.') + '</div>' +
        '<div class="r">Yuborilmagan o‘zgarishlar: <b>' + st.pending + '</b></div>' +
        '<div class="r">Oxirgi sinxronlash: <b>' + fmtT(st.lastSync) + '</b></div>' +
        (bad ? '<div class="r" style="color:#b91c1c"><b>Qabul qilinmaganlar:</b><br>' + st.failed.slice(-5).map(function (f) { return '• ' + esc(f.label) + ': ' + esc(f.error); }).join('<br>') + '</div>' : '') +
        '<button class="p" id="tnSyncNow">🔄 Hozir sinxronlash</button>' + (bad ? '<button id="tnClearFail">Tozalash</button>' : '') +
        '<button id="tnWarmBtn">📥 Oflayn uchun yuklash</button>' + (deferred ? '<button id="tnInstallBtn">📲 O‘rnatish</button>' : '') + '<button id="tnUrlBtn">⚙️ Server manzili</button>';
      var q = function (id, f) { var b = document.getElementById(id); if (b) b.onclick = f; };
      q('tnSyncNow', function () { post({ fn: 'ping' }, 10000).then(function () { toast('🟢 Ulanish bor'); flush(); }, function () { toast('📴 Hozircha internet yo‘q', true); }); });
      q('tnClearFail', function () { st.failed = []; try { LS.removeItem('tn_failed'); } catch (e) {} render(); });
      q('tnWarmBtn', function () { if (window.tnWarm) { window.tnWarm(true); toast('📥 Ma’lumotlar qurilmaga yuklanmoqda…'); } });
      q('tnInstallBtn', installNow);
      q('tnUrlBtn', function () { var u = window.prompt('Apps Script veb-ilova manzili (…/exec):', LS.getItem(URL_KEY) || ''); if (validUrl(u)) { LS.setItem(URL_KEY, u.trim()); toast('Saqlandi'); } });
    }
  }
  var toastT = 0;
  function toast(msg, err) {
    if (!document.body) return;
    var t = el('tnToast'); t.textContent = msg; t.className = err ? 'e' : ''; t.style.display = 'block';
    clearTimeout(toastT); toastT = setTimeout(function () { t.style.display = 'none'; }, err ? 6000 : 3200);
  }

  // ---------------------------------------------------------------- o'rnatish (Android / Windows: Chrome, Edge)
  var deferred = null;
  function installNow() {
    if (!deferred) return;
    deferred.prompt();
    deferred.userChoice.then(function () { deferred = null; var b = document.getElementById('tnInstall'); if (b) b.style.display = 'none'; render(); });
  }
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault(); deferred = e;
    var standalone = window.matchMedia && matchMedia('(display-mode: standalone)').matches;
    var until = +LS.getItem('tn_install_hide') || 0;
    if (standalone || Date.now() < until) return;
    var b = el('tnInstall');
    b.innerHTML = '📲 Ilovani qurilmaga o‘rnating: tezroq ochiladi va internetsiz ham ishlaydi.<br><button class="p" id="tnInstOk">O‘rnatish</button><button id="tnInstNo">Keyinroq</button>';
    b.style.display = 'block';
    document.getElementById('tnInstOk').onclick = installNow;
    document.getElementById('tnInstNo').onclick = function () { b.style.display = 'none'; LS.setItem('tn_install_hide', String(Date.now() + 7 * 864e5)); };
  });
  window.addEventListener('appinstalled', function () { deferred = null; var b = document.getElementById('tnInstall'); if (b) b.style.display = 'none'; toast('✅ Ilova o‘rnatildi'); });

  // ---------------------------------------------------------------- ishga tushirish
  var st0 = document.createElement('style'); st0.textContent = css; document.head.appendChild(st0);
  window.addEventListener('online', function () { setOffline(false); kickFlush(); render(); });
  window.addEventListener('offline', function () { setOffline(true); render(); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) { kickFlush(); } });
  setInterval(function () {
    if (!st.ready) return;
    if (st.offline && navigator.onLine !== false) post({ fn: 'ping' }, 8000).then(function () { kickFlush(); }, function () {});
    else if (st.pending && !st.flushing) kickFlush();
  }, 20000);
  ready.then(function () { if (st.pending) kickFlush(); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render); else render();
  if ('serviceWorker' in navigator && /^https:|^http:\/\/localhost|^http:\/\/127\.0\.0\.1/.test(location.href)) {
    window.addEventListener('load', function () { navigator.serviceWorker.register('sw.js').catch(function () {}); });
  }

  window.OFFLINE = { toast: toast, state: st, flush: flush, clearCache: clearCache, post: post, idb: idb, ready: ready };
})();
