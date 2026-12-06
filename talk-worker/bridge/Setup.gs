/**
 * Setup.gs — the talk sheet: its tabs, the settings rows, the users' codes and links.
 * This sheet and this script belong to the talk app only. Nothing here touches the reading app.
 *
 * Once, in the script editor: run setup(). It builds the tabs, two users (אלין, אבא) with
 * codes and links, and the bridge secret (shown in the run log, to copy to Cloudflare).
 * Afterwards the menu "שיחה עם המורה" in the sheet has the same actions.
 */

var PAGE_URL = 'https://michael-shalamaev.github.io/Aline-Reading/talk/';

var TABS = {
  settings: 'הגדרות',
  plan: 'תוכנית',
  state: 'מצב',
  structures: 'מבנים',
  review: 'חזרה במרווחים',
  sessions: 'יומן סשנים',
  errors: 'יומן טעויות'
};

var HEADERS = {
  plan: ['#', 'סוג', 'מזהה', 'מבנה', 'דוגמה', 'משימה א', 'משימה ב', 'סצנה'],
  state: ['משתמש', 'יחידה', 'שלב', 'לולאות', 'סשנים מושלמים', 'סשן מושלם אחרון', 'אבחון', 'פתוחים'],
  structures: ['משתמש', 'מזהה', 'מבנה', 'סטטוס', 'דיוק אחרון %', 'הקשרים', 'תאריך שליטה', 'לולאות'],
  review: ['משתמש', 'משפט נכון', 'משפט מקורי', 'מבנה', 'קופסה', 'חוזר בסשן מספר'],
  sessions: ['תאריך', 'משתמש', 'מזהה סשן', 'סוג', 'מבנה', 'שלב', 'דקות פעילות', 'הושלם', 'קידם', 'דיוק %', 'טעויות', 'חימום', 'אירוע', 'הערות', 'שתיקה (דקות)', 'תשובות', 'מקור הקטע', 'תמלול'],
  errors: ['תאריך', 'משתמש', 'משפט מקורי', 'משפט מתוקן', 'מבנה', 'תוקן לבד']
};

// key (column A), explanation (column B), default for a new user. All thresholds are here (spec ch. 11).
var SETTING_DEFS = [
  { key: 'name', label: 'שם (על המסך)', def: '' },
  { key: 'nameEn', label: 'שם באנגלית (בקטע ובדברי המורה)', def: '' },
  { key: 'code', label: 'קוד אישי (נוצר לבד)', def: '' },
  { key: 'link', label: 'קישור אישי (נוצר לבד)', def: '' },
  { key: 'active', label: 'פעיל (כן / לא)', def: 'כן', choices: ['כן', 'לא'] },
  { key: 'gender', label: 'מין (נקבה / זכר)', def: 'נקבה', choices: ['נקבה', 'זכר'] },
  { key: 'age', label: 'גיל (משפיע על החיזוקים ועל הנושאים)', def: '' },
  { key: 'description', label: 'תיאור למורה, באנגלית', def: '' },
  { key: 'level', label: 'רמה', def: 'A1-A2', choices: ['A1', 'A1-A2', 'A2', 'A2-B1', 'B1', 'B2', 'C1'] },
  { key: 'about', label: 'עליי: תחביבים, משפחה, חיות (המורה והקטע משתמשים בזה)', def: '' },
  { key: 'teacherName', label: 'שם המורה', def: 'Miss Bella' },
  { key: 'voice', label: 'הקול של המורה (בוחרים בדף הקולות)', def: 'Sulafat' },
  { key: 'baseMinutes', label: 'משך מינימום בהתחלה (דקות)', def: 8 },
  { key: 'stepMinutes', label: 'תוספת לכל עלייה (דקות)', def: 1 },
  { key: 'sessionsPerStep', label: 'סשנים מושלמים לכל עלייה', def: 10 },
  { key: 'capMinutes', label: 'תקרת משך המינימום (דקות)', def: 20 },
  { key: 'maxMinutes', label: 'משך מקסימלי לסשן (דקות)', def: 25 },
  { key: 'passPercent', label: 'שליטה: דיוק לעבור למבנה הבא (%)', def: 80 },
  { key: 'retryPercent', label: 'שליטה: מתחת לזה, לולאת חיזוק (%)', def: 70 },
  { key: 'minContexts', label: 'מינימום הקשרים כדי שבדיקה תיחשב', def: 8 },
  { key: 'maxLoops', label: 'מקסימום לולאות חיזוק', def: 2 },
  { key: 'warmupDays', label: 'הפסקה שמוסיפה חימום (ימים)', def: 7 },
  { key: 'refreshDays', label: 'הפסקה שמורידה שלב (ימים)', def: 21 },
  { key: 'diagnosticSessions', label: 'סשני אבחון בהתחלה', def: 2 },
  { key: 'diagnosticPercent', label: 'אבחון: דיוק לסימון כנשלט (%)', def: 90 },
  { key: 'maxReviewItems', label: 'פריטי חזרה לכל היותר בסשן', def: 3 },
  { key: 'silenceStopSec', label: 'שתיקה: אחרי כמה שניות השעון עוצר', def: 20 },
  { key: 'silencePauseSec', label: 'שתיקה: אחרי כמה שניות השיחה מושהית', def: 60 },
  { key: 'silenceCloseMin', label: 'שתיקה: אחרי כמה דקות בהשהיה הסשן נסגר', def: 5 },
  { key: 'correction', label: 'תיקון שגיאות: "לפי השלב" או "כל שגיאה בעדינות"', def: 'לפי השלב', choices: ['לפי השלב', 'כל שגיאה בעדינות'] },
  { key: 'jumpTo', label: 'בדיקה: לקפוץ למבנה ושלב, למשל s04 2 (או s04-2). או reset להתחלה מחדש', def: '' },
  { key: 'keepTranscript', label: 'לשמור תמלול לבדיקה (כן / לא). קישור ביומן הסשנים', def: 'לא', choices: ['כן', 'לא'] },
  { key: 'transcriptDays', label: 'אחרי כמה ימים התמלול נמחק', def: 30 }
];

var FIRST_USERS = [
  { name: 'אלין', nameEn: 'Alin', gender: 'נקבה', age: 10, description: 'a 10-year-old girl in Israel, 5th grade' },
  { name: 'אבא', nameEn: 'Dad', gender: 'זכר', description: 'an adult learner' }
];

/** Builds or repairs everything. Safe to run again: nothing filled in is overwritten. */
function setup() {
  Object.keys(HEADERS).forEach(function (k) {
    var sh = tab(TABS[k]);
    var h = HEADERS[k];
    sh.getRange(1, 1, 1, h.length).setValues([h]).setFontWeight('bold').setBackground('#e3efe9');
    sh.setFrozenRows(1);
  });
  setupSettings();
  writeCodesAndLinks();
  if (!PropertiesService.getScriptProperties().getProperty('BRIDGE_SECRET')) {
    PropertiesService.getScriptProperties().setProperty('BRIDGE_SECRET', makeCode(32));
  }
  Logger.log('הסוד של הגשר (BRIDGE_SECRET), להעתקה לקלאודפלייר: ' + PropertiesService.getScriptProperties().getProperty('BRIDGE_SECRET'));
  Logger.log('אחרי הפריסה, הכתובת של הגשר היא כתובת יישום האינטרנט (BRIDGE_URL).');
}

function ss() { return SpreadsheetApp.getActiveSpreadsheet(); }

function tab(name) {
  var sh = ss().getSheetByName(name);
  return sh || ss().insertSheet(name);
}

function setupSettings() {
  var sh = tab(TABS.settings);
  var values = sh.getDataRange().getValues();
  if (!values.length || values[0][0] !== 'key') {
    sh.getRange(1, 1, 1, 2).setValues([['key', 'הסבר']]).setFontWeight('bold').setBackground('#e3efe9');
    values = sh.getDataRange().getValues();
  }
  var have = {};
  values.forEach(function (r, i) {
    if (i === 0) return;
    have[String(r[0])] = true;
    var d = SETTING_DEFS.filter(function (x) { return x.key === r[0]; })[0];
    if (d && r[1] !== d.label) sh.getRange(i + 1, 2).setValue(d.label);
  });
  var width = Math.max(2, sh.getLastColumn());
  SETTING_DEFS.forEach(function (d) {
    if (have[d.key]) return;
    var row = [d.key, d.label];
    for (var c = 2; c < width; c++) row.push(d.def);
    sh.appendRow(row);
  });
  if (sh.getLastColumn() <= 2) FIRST_USERS.forEach(function (u) { addUser(u); });
  addChoices(sh);
  sh.setFrozenRows(1);
  sh.setFrozenColumns(2);
}

/** A drop-down list in the rows that take one of a few values (correction, gender, level...). */
function addChoices(sh) {
  var keys = sh.getRange(1, 1, sh.getLastRow(), 1).getValues();
  var width = Math.max(sh.getLastColumn(), 3) + 5; // a few empty columns for users added by hand
  keys.forEach(function (r, i) {
    var d = SETTING_DEFS.filter(function (x) { return x.key === r[0]; })[0];
    if (!d || !d.choices) return;
    var rule = SpreadsheetApp.newDataValidation().requireValueInList(d.choices, true).setAllowInvalid(false).build();
    sh.getRange(i + 1, 3, 1, width - 2).setDataValidation(rule);
  });
}

/** Adds a column for another user, with the defaults and a new code and link. */
function addUser(preset) {
  var p = preset && preset.name ? preset : {};
  var sh = tab(TABS.settings);
  var col = Math.max(3, sh.getLastColumn() + 1);
  var keys = sh.getRange(1, 1, sh.getLastRow(), 1).getValues();
  sh.getRange(1, col).setValue(p.name || ('משתמש ' + (col - 2))).setFontWeight('bold').setBackground('#eef3fb');
  keys.forEach(function (r, i) {
    if (i === 0) return;
    var d = SETTING_DEFS.filter(function (x) { return x.key === r[0]; })[0];
    if (!d) return;
    var v = p[d.key] !== undefined ? p[d.key] : d.def;
    if (d.key === 'code') v = makeCode(20);
    sh.getRange(i + 1, col).setValue(v);
  });
  writeCodesAndLinks();
}

/** Every user without a code gets one; every user gets the link made of their code. */
function writeCodesAndLinks() {
  var sh = tab(TABS.settings);
  var values = sh.getDataRange().getValues();
  var codeRow = -1, linkRow = -1, nameRow = -1;
  values.forEach(function (r, i) {
    if (r[0] === 'code') codeRow = i;
    if (r[0] === 'link') linkRow = i;
    if (r[0] === 'name') nameRow = i;
  });
  if (codeRow < 0 || linkRow < 0) return;
  for (var col = 2; col < values[0].length; col++) {
    var hasUser = nameRow >= 0 && String(values[nameRow][col]).trim();
    if (!hasUser) continue;
    var code = String(values[codeRow][col]).trim();
    if (!code) { code = makeCode(20); sh.getRange(codeRow + 1, col + 1).setValue(code); }
    sh.getRange(linkRow + 1, col + 1).setValue(PAGE_URL + '?k=' + encodeURIComponent(code));
  }
}

function makeCode(n) {
  var abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  var hex = '';
  while (hex.length < n * 2) hex += Utilities.getUuid().replace(/-/g, '');
  var out = '';
  for (var i = 0; i < n; i++) out += abc.charAt(parseInt(hex.substr(i * 2, 2), 16) % abc.length);
  return out;
}

/** The sheet's menu. Runs by itself when the sheet opens; running it from the editor does nothing. */
function onOpen() {
  try {
    SpreadsheetApp.getUi().createMenu('שיחה עם המורה')
      .addItem('הקמה ותיקון של הלשוניות', 'setup')
      .addItem('הוספת משתמש', 'addUser')
      .addItem('יצירת קודים וקישורים חסרים', 'writeCodesAndLinks')
      .addToUi();
  } catch (e) {
    Logger.log('התפריט נוצר רק כשפותחים את הגיליון. כדי להקים את הלשוניות מריצים את setup.');
  }
}
