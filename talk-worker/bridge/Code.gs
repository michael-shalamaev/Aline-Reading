/**
 * Code.gs — the bridge between the talk server (aline-talk) and the talk sheet.
 * Deployed as a web app; every request must carry BRIDGE_SECRET (a Script Property, made by setup()).
 *   talkConfig  → the users (settings tab) and the plan (plan tab)
 *   talkReport  → rows mirrored from the server: snapshot / session / errors / seedPlan
 * The database in Cloudflare is the source of truth; this sheet is for settings and for looking.
 */

function doGet() {
  return out({ ok: true, data: { name: 'talk bridge' } });
}

function doPost(e) {
  var req = {};
  try {
    req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var secret = PropertiesService.getScriptProperties().getProperty('BRIDGE_SECRET');
    if (!secret || String(req.secret || '') !== secret) return out({ ok: false, error: { code: 'unauthorized', message: 'Bad bridge secret' } });
    if (req.action === 'talkConfig') return out({ ok: true, data: talkConfig() });
    if (req.action === 'talkReport') return out({ ok: true, data: talkReport(req.items || []) });
    return out({ ok: false, error: { code: 'bad_action', message: String(req.action) } });
  } catch (err) {
    return out({ ok: false, error: { code: 'bridge_error', message: String((err && err.message) || err) } });
  }
}

function out(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/* ---------- reading the sheet ---------- */

function talkConfig() {
  return { users: readUsers(), plan: readPlan(), sheetUrl: ss().getUrl() };
}

/** One object per user column: { name, nameEn, code, active, ... } by the keys of column A. */
function readUsers() {
  var values = tab(TABS.settings).getDataRange().getValues();
  var users = [];
  for (var col = 2; values.length && col < values[0].length; col++) {
    var u = {};
    for (var r = 1; r < values.length; r++) {
      var key = String(values[r][0]).trim();
      if (key) u[key] = values[r][col];
    }
    if (String(u.name || '').trim() && String(u.code || '').trim()) users.push(u);
  }
  return users;
}

function readPlan() {
  var values = tab(TABS.plan).getDataRange().getValues();
  var rows = [];
  for (var r = 1; r < values.length; r++) {
    var v = values[r];
    if (!String(v[2]).trim()) continue;
    rows.push({ kind: String(v[1]), id: String(v[2]).trim(), name: v[3], example: v[4], taskA: v[5], taskB: v[6], scene: v[7] });
  }
  return rows;
}

/* ---------- writing the mirrored rows ---------- */

function talkReport(items) {
  var cache = CacheService.getScriptCache();
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    return {
      results: items.map(function (it) {
        // The server may send an item again (its answer got lost): an item already done is skipped.
        var doneKey = 'talk_done_' + it.id;
        if (it.id && cache.get(doneKey)) return { id: it.id, ok: true, again: true };
        try {
          applyItem(it);
          if (it.id) cache.put(doneKey, '1', 21600);
          return { id: it.id, ok: true };
        } catch (e) {
          console.error('talkReport: ' + it.kind + ' ' + it.id + ': ' + ((e && e.message) || e)); // shown in Executions
          return { id: it.id, ok: false, error: String((e && e.message) || e) };
        }
      })
    };
  } finally {
    lock.releaseLock();
  }
}

function applyItem(it) {
  switch (it.kind) {
    case 'snapshot':
      replaceUserRows(TABS.state, it.user, [it.state]);
      replaceUserRows(TABS.structures, it.user, it.structures || []);
      replaceUserRows(TABS.review, it.user, it.review || []);
      return;
    case 'session':
      appendRows(TABS.sessions, [it.row]);
      return;
    case 'errors':
      appendRows(TABS.errors, it.rows || []);
      return;
    case 'seedPlan':
      seedPlan(it.rows || []);
      return;
    case 'setSetting':
      setSetting(it.user, it.key, it.value);
      return;
    default:
      throw new Error('Unknown item: ' + it.kind);
  }
}

/** Replaces the rows of one user (column A) with new ones, leaving the other users' rows. */
function replaceUserRows(name, user, rows) {
  var sh = tab(name);
  var values = sh.getDataRange().getValues();
  var header = values[0] || HEADERS[keyOf(name)];
  var keep = values.slice(1).filter(function (r) { return String(r[0]) !== String(user) && r.join('') !== ''; });
  var all = keep.concat(rows);
  var width = header.length;
  var lastRow = Math.max(values.length, 1);
  if (lastRow > 1) sh.getRange(2, 1, lastRow - 1, Math.max(width, values[0].length)).clearContent();
  if (all.length) sh.getRange(2, 1, all.length, width).setValues(all.map(function (r) { return pad(r, width); }));
}

function appendRows(name, rows) {
  if (!rows.length) return;
  var sh = tab(name);
  var width = HEADERS[keyOf(name)].length;
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, width).setValues(rows.map(function (r) { return pad(r, width); }));
}

/** One setting of one user (the learner's choice of voice or teacher name, from the voices page). */
function setSetting(user, key, value) {
  if (['voice', 'teacherName'].indexOf(key) < 0) throw new Error('Not allowed: ' + key);
  var sh = tab(TABS.settings);
  var values = sh.getDataRange().getValues();
  var nameRow = -1, keyRow = -1;
  values.forEach(function (r, i) { if (r[0] === 'name') nameRow = i; if (r[0] === key) keyRow = i; });
  if (nameRow < 0 || keyRow < 0) throw new Error('Settings rows missing: run setup');
  for (var col = 2; col < values[0].length; col++) {
    if (String(values[nameRow][col]).trim() === String(user)) { sh.getRange(keyRow + 1, col + 1).setValue(value); return; }
  }
  throw new Error('No such user: ' + user);
}

/** The default plan, written once when the plan tab is still empty. */
function seedPlan(rows) {
  var sh = tab(TABS.plan);
  if (sh.getLastRow() > 1) return;
  var width = HEADERS.plan.length;
  var data = rows.map(function (r, i) {
    return [i + 1, r.kind === 'review' ? 'חזרה' : 'מבנה', r.id, r.name || '', r.example || '', r.taskA || '', r.taskB || '', r.scene || ''];
  });
  if (data.length) sh.getRange(2, 1, data.length, width).setValues(data);
}

function keyOf(name) {
  for (var k in TABS) if (TABS[k] === name) return k;
  return '';
}

function pad(r, width) {
  var x = r.slice(0, width);
  while (x.length < width) x.push('');
  return x;
}
