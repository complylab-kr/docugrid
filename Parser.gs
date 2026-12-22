/**
 * DocuGrid — Parser.gs (pure functions, no Apps Script services)
 *
 * Turns plain text / CSV / TSV / extracted PDF text into clean rows for a Google Sheet.
 * Everything runs inside the user's own Apps Script execution and browser: no external
 * AI / OCR / document server is called, so variable cost per document is $0.
 *
 * Design rules:
 *  - No access to Apps Script globals here (easy to unit-test with QuickJS/dukpy).
 *  - Deterministic only: no network, no LLM.
 *  - Output is sanitised before it reaches Sheet cells (formula-injection safe).
 */
var DocuGrid = DocuGrid || {};

DocuGrid.VERSION = '0.1.0';
DocuGrid.LIMITS = {
  MAX_ROWS: 5000,
  MAX_COLS: 60,
  MAX_CELL_CHARS: 5000,
  MAX_TEXT_CHARS: 300000
};

/* ------------------------------------------------------------------ *
 * 0. Small helpers
 * ------------------------------------------------------------------ */

DocuGrid.trim_ = function (s) {
  return String(s == null ? '' : s).replace(/^[\s\u00a0]+|[\s\u00a0]+$/g, '');
};

DocuGrid.pad2_ = function (n) {
  return (n < 10 ? '0' : '') + n;
};

DocuGrid.cleanText = function (text) {
  var s = String(text == null ? '' : text);
  if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
  s = s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  return s;
};

/* ------------------------------------------------------------------ *
 * 1. Number / date normalisation
 * ------------------------------------------------------------------ */

var DG_CURRENCY_CODES = [
  'USD', 'EUR', 'GBP', 'KRW', 'JPY', 'CAD', 'AUD', 'INR', 'SGD', 'CHF', 'CNY', 'HKD',
  'NZD', 'SEK', 'NOK', 'DKK', 'PLN', 'BRL', 'MXN', 'ZAR', 'AED', 'THB', 'TWD', 'CZK',
  'HUF', 'ILS', 'MYR', 'PHP', 'IDR', 'VND'
];

/**
 * Parse a money-ish string into a finite number, or null when it is not a number.
 * Handles $ / € / £ / ¥ / ₩ / ₹, currency codes, thousands separators,
 * European decimal commas, "(123.45)" negatives and trailing minus signs.
 */
DocuGrid.parseAmount = function (value) {
  if (typeof value === 'number') return isFinite(value) ? value : null;
  if (value == null) return null;
  var s = String(value).replace(/\u00a0/g, ' ').replace(/\u2212/g, '-');
  s = DocuGrid.trim_(s);
  if (!s) return null;

  var negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }

  var codeRe = new RegExp('^(' + DG_CURRENCY_CODES.join('|') + ')\\s*', 'i');
  var codeReEnd = new RegExp('\\s*(' + DG_CURRENCY_CODES.join('|') + ')$', 'i');
  s = s.replace(codeRe, '').replace(codeReEnd, '');
  s = s.replace(/[$€£¥₩₹₽₺₴₫฿₱₪₦₵₡]/g, '');
  s = s.replace(/[\s']/g, '');
  s = s.replace(/^(?:US|CA|AU|NZ|HK|SG|R|C|A)\$/i, '');
  if (!s) return null;

  if (/^[-+±]/.test(s)) {
    if (s.charAt(0) === '-') negative = true;
    s = s.slice(1);
  }
  if (s.charAt(s.length - 1) === '-') {
    negative = true;
    s = s.slice(0, -1);
  }

  var hasComma = s.indexOf(',') !== -1;
  var hasDot = s.indexOf('.') !== -1;
  if (hasComma && hasDot) {
    if (s.lastIndexOf(',') > s.lastIndexOf('.')) {
      s = s.replace(/\./g, '').replace(',', '.');
    } else {
      s = s.replace(/,/g, '');
    }
  } else if (hasComma) {
    if (/^\d{1,3}(,\d{3})+$/.test(s)) {
      s = s.replace(/,/g, '');
    } else if (/^\d+,\d{1,2}$/.test(s)) {
      s = s.replace(',', '.');
    } else if (/^\d{1,3}(,\d{3})+,\d{1,2}$/.test(s)) {
      s = s.replace(/,(\d{1,2})$/, '.$1').replace(/,/g, '');
    } else {
      return null;
    }
  } else if (hasDot) {
    if (/^\d{1,3}(\.\d{3})+$/.test(s)) {
      // 1.234.567 — European thousands
      s = s.replace(/\./g, '');
    } else if ((s.match(/\./g) || []).length > 1) {
      if (/^\d{1,3}(\.\d{3})+\.\d{1,2}$/.test(s)) {
        s = s.replace(/\.(\d{1,2})$/, ',$1').replace(/\./g, '').replace(',', '.');
      } else {
        return null;
      }
    }
  }

  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  var n = parseFloat(s);
  if (!isFinite(n)) return null;
  return negative ? -n : n;
};

var DG_MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
};

/** Parse a date-ish string into 'YYYY-MM-DD', or null. */
DocuGrid.parseDate = function (value, opts) {
  opts = opts || {};
  if (value == null) return null;
  if (value instanceof Date && !isNaN(value.getTime())) {
    return value.getUTCFullYear() + '-' + DocuGrid.pad2_(value.getUTCMonth() + 1) + '-' + DocuGrid.pad2_(value.getUTCDate());
  }
  var s = DocuGrid.trim_(String(value));
  if (!s) return null;
  s = s.replace(/[T ]\d{1,2}:\d{2}(:\d{2})?.*$/, '');
  s = s.replace(/(\d)(st|nd|rd|th)\b/i, '$1');

  var y = 0, m = 0, d = 0, mm;
  if ((mm = s.match(/^(\d{4})[.\-\/](\d{1,2})[.\-\/](\d{1,2})$/))) {
    y = +mm[1]; m = +mm[2]; d = +mm[3];
  } else if ((mm = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/))) {
    var a = +mm[1], b = +mm[2];
    y = +mm[3];
    if (opts.dayFirst) { d = a; m = b; }
    else if (a > 12 && b <= 12) { d = a; m = b; }
    else { m = a; d = b; }
  } else if ((mm = s.match(/^(\d{1,2})[\s\-\/.]*([A-Za-z]{3,9})\.?[\s\-\/,]+(\d{4})$/))) {
    d = +mm[1]; m = DG_MONTHS[mm[2].slice(0, 3).toLowerCase()] || 0; y = +mm[3];
  } else if ((mm = s.match(/^([A-Za-z]{3,9})\.?[\s\-\/.]?(\d{1,2}),?[\s\-\/.]*(\d{4})$/))) {
    m = DG_MONTHS[mm[1].slice(0, 3).toLowerCase()] || 0; d = +mm[2]; y = +mm[3];
  } else if ((mm = s.match(/^(\d{4})(\d{2})(\d{2})$/))) {
    y = +mm[1]; m = +mm[2]; d = +mm[3];
  } else {
    return null;
  }
  if (!y || !m || !d) return null;
  if (y < 1990 || y > 2100) return null;
  var dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return y + '-' + DocuGrid.pad2_(m) + '-' + DocuGrid.pad2_(d);
};

/* ------------------------------------------------------------------ *
 * 2. CSV / TSV parsing
 * ------------------------------------------------------------------ */

/** Guess the delimiter used by a delimited text from the first lines. */
DocuGrid.detectDelimiter = function (text) {
  var s = DocuGrid.cleanText(text);
  var lines = s.split('\n');
  var sample = [];
  for (var i = 0; i < lines.length && sample.length < 20; i++) {
    if (DocuGrid.trim_(lines[i])) sample.push(lines[i]);
  }
  if (!sample.length) return ',';
  var cands = ['\t', ';', ',', '|'];
  var best = ',', bestScore = 0;
  for (var c = 0; c < cands.length; c++) {
    var ch = cands[c];
    var counts = {};
    for (var j = 0; j < sample.length; j++) {
      var n = 0, inQ = false, line = sample[j];
      for (var k = 0; k < line.length; k++) {
        var cc = line.charAt(k);
        if (cc === '"') inQ = !inQ;
        else if (cc === ch && !inQ) n++;
      }
      if (n > 0) counts[n] = (counts[n] || 0) + 1;
    }
    var mode = 0, modeCount = 0;
    for (var key in counts) {
      if (Object.prototype.hasOwnProperty.call(counts, key)) {
        if (counts[key] > modeCount) { modeCount = counts[key]; mode = parseInt(key, 10); }
      }
    }
    var score = mode * modeCount;
    if (score > bestScore) { bestScore = score; best = ch; }
  }
  return best;
};

/** RFC 4180-style parser with quote support. Returns array of row arrays. */
DocuGrid.parseDelimitedRaw = function (text, delimiter) {
  var s = DocuGrid.cleanText(text);
  var rows = [], row = [], field = '', inQuotes = false;
  for (var i = 0; i < s.length; i++) {
    var ch = s.charAt(i);
    if (inQuotes) {
      if (ch === '"') {
        if (s.charAt(i + 1) === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"' && field === '') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field); field = '';
    } else if (ch === '\n') {
      row.push(field); rows.push(row); row = []; field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
};

/** Drop fully empty rows and trailing empty columns. */
DocuGrid.tidyRows_ = function (rows) {
  var out = [];
  var width = 0;
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    var any = false;
    for (var j = 0; j < r.length; j++) {
      r[j] = DocuGrid.trim_(r[j]);
      if (r[j] !== '') any = true;
    }
    if (any) {
      out.push(r);
      if (r.length > width) width = r.length;
    }
  }
  while (width > 0) {
    var empty = true;
    for (var k = 0; k < out.length; k++) {
      if (out[k][width - 1] !== undefined && out[k][width - 1] !== '') { empty = false; break; }
    }
    if (empty) width--; else break;
  }
  for (var m = 0; m < out.length; m++) {
    while (out[m].length < width) out[m].push('');
    if (out[m].length > width) out[m] = out[m].slice(0, width);
  }
  return out;
};

/**
 * Parse delimited text to {headers, rows, delimiter, warnings}.
 * The first non-empty row is treated as the header row.
 */
DocuGrid.parseCSV = function (text, opts) {
  opts = opts || {};
  var delimiter = opts.delimiter || DocuGrid.detectDelimiter(text);
  var raw = DocuGrid.tidyRows_(DocuGrid.parseDelimitedRaw(text, delimiter));
  var warnings = [];
  if (!raw.length) return { headers: [], rows: [], delimiter: delimiter, warnings: ['The file is empty.'] };
  var headers = raw[0].map(function (h, idx) { return h || ('Column ' + (idx + 1)); });
  var rows = raw.slice(1);
  if (opts.header === false) {
    rows = raw;
    headers = headers.map(function (h, idx) { return 'Column ' + (idx + 1); });
  }
  return { headers: headers, rows: rows, delimiter: delimiter, warnings: warnings };
};

/* ------------------------------------------------------------------ *
 * 3. Text tables (pipe tables, tab/comma text, fixed width)
 * ------------------------------------------------------------------ */

DocuGrid.isSeparatorRow_ = function (cells) {
  for (var i = 0; i < cells.length; i++) {
    if (!/^:?-{2,}:?$/.test(DocuGrid.trim_(cells[i])) && !/^={2,}$/.test(DocuGrid.trim_(cells[i]))) return false;
  }
  return true;
};

DocuGrid.parsePipeTable_ = function (lines) {
  var rows = [];
  for (var i = 0; i < lines.length; i++) {
    var line = DocuGrid.trim_(lines[i]);
    if (!line || line.indexOf('|') === -1) continue;
    var cells = line.split('|').map(DocuGrid.trim_);
    if (cells.length && cells[0] === '') cells.shift();
    if (cells.length && cells[cells.length - 1] === '') cells.pop();
    if (cells.length < 2) continue;
    if (DocuGrid.isSeparatorRow_(cells)) continue;
    rows.push(cells);
  }
  return DocuGrid.tidyRows_(rows);
};

DocuGrid.parseTableLines = function (text) {
  var s = DocuGrid.cleanText(text);
  var lines = s.split('\n');
  var nonEmpty = [];
  for (var i = 0; i < lines.length; i++) if (DocuGrid.trim_(lines[i])) nonEmpty.push(lines[i]);
  var result = { headers: [], rows: [], layout: 'empty', warnings: [] };
  if (!nonEmpty.length) { result.warnings.push('The document has no text lines.'); return result; }

  // 1) Pipe table
  var pipeLines = 0;
  for (var p = 0; p < nonEmpty.length; p++) if (nonEmpty[p].indexOf('|') !== -1) pipeLines++;
  if (pipeLines >= Math.ceil(nonEmpty.length * 0.6) && pipeLines >= 2) {
    var prow = DocuGrid.parsePipeTable_(nonEmpty);
    if (prow.length >= 1) {
      result.layout = 'pipe';
      result.headers = prow[0].map(function (h, idx) { return h || ('Column ' + (idx + 1)); });
      result.rows = prow.slice(1);
      return result;
    }
  }

  // 2) Tab / semicolon / comma delimited
  var delim = DocuGrid.detectDelimiter(s);
  var raw = DocuGrid.tidyRows_(DocuGrid.parseDelimitedRaw(s, delim));
  var multiColRows = 0;
  for (var r = 0; r < raw.length; r++) if (raw[r].length >= 2) multiColRows++;
  if (multiColRows >= 2 && raw.length >= 2) {
    result.layout = 'delimited';
    result.delimiter = delim;
    result.headers = raw[0].map(function (h, idx) { return h || ('Column ' + (idx + 1)); });
    result.rows = raw.slice(1);
    return result;
  }

  // 3) Fixed-width: split on runs of 2+ spaces
  var fw = [];
  for (var f = 0; f < nonEmpty.length; f++) {
    var parts = DocuGrid.trim_(nonEmpty[f]).split(/\s{2,}|\t/).map(DocuGrid.trim_);
    if (parts.length >= 2) fw.push(parts);
  }
  if (fw.length >= 2) {
    var fwTidy = DocuGrid.tidyRows_(fw);
    if (fwTidy.length >= 2 && fwTidy[0].length >= 2) {
      result.layout = 'spaces';
      result.headers = fwTidy[0].map(function (h, idx) { return h || ('Column ' + (idx + 1)); });
      result.rows = fwTidy.slice(1);
      return result;
    }
  }

  // 4) Single column fallback
  result.layout = 'single';
  result.headers = ['Text'];
  result.rows = nonEmpty.map(function (l) { return [DocuGrid.trim_(l)]; });
  return result;
};

/* ------------------------------------------------------------------ *
 * 4. Invoice / receipt field extraction
 * ------------------------------------------------------------------ */

DocuGrid.currencyFromText_ = function (text, fallback) {
  var up = String(text || '');
  var code = up.match(/\b(USD|EUR|GBP|KRW|JPY|CAD|AUD|INR|SGD|CHF|CNY|HKD|NZD|SEK|NOK|DKK|PLN|BRL|MXN|ZAR|AED|THB|TWD)\b/);
  if (code) return code[1];
  if (up.indexOf('€') !== -1) return 'EUR';
  if (up.indexOf('£') !== -1) return 'GBP';
  if (up.indexOf('₩') !== -1) return 'KRW';
  if (up.indexOf('₹') !== -1) return 'INR';
  if (/C\$/.test(up)) return 'CAD';
  if (/A\$/.test(up)) return 'AUD';
  if (up.indexOf('¥') !== -1) return 'JPY';
  if (up.indexOf('$') !== -1) return 'USD';
  return fallback || '';
};

/** Collect "Key: value" (or "Key # value") style pairs from each line. */
DocuGrid.extractKeyValues_ = function (text) {
  var out = [];
  var lines = DocuGrid.cleanText(text).split('\n');
  for (var i = 0; i < lines.length; i++) {
    var line = DocuGrid.trim_(lines[i]);
    if (!line) continue;
    var m = line.match(/^([A-Za-z][A-Za-z0-9 &\/().#'\-]{0,34}?)\s*(?::|#)\s*(.+)$/);
    if (m) {
      out.push({ key: DocuGrid.trim_(m[1]), value: DocuGrid.trim_(m[2]), line: i });
    }
  }
  return out;
};

DocuGrid.pickByKey_ = function (pairs, re) {
  for (var i = 0; i < pairs.length; i++) {
    if (re.test(pairs[i].key)) return pairs[i].value;
  }
  return null;
};

DocuGrid.extractFields = function (text, docType) {
  var s = DocuGrid.cleanText(text);
  var lines = s.split('\n');
  var pairs = DocuGrid.extractKeyValues_(s);
  var fields = {
    vendor: '', document_no: '', date: '', due_date: '', currency: '',
    po_number: '', subtotal: null, tax: null, total: null, bill_to: ''
  };

  // --- document number
  var docNo = DocuGrid.pickByKey_(pairs, /^(invoice|receipt|bill|statement|document|doc)\s*(no\.?|number|num\.?|#)$/i) ||
              DocuGrid.pickByKey_(pairs, /^(ref(erence)?|doc(ument)?\s*id|invoice\s*id|number)$/i);
  if (!docNo) {
    var mNo = s.match(/(?:invoice|receipt|statement|bill|credit\s*note)\s*(?:no\.?|number|num\.?|#|id)\s*[:#\-]?\s*([A-Z0-9][A-Z0-9\-\/._]{1,})/i);
    if (mNo) docNo = mNo[1];
  }
  fields.document_no = docNo ? DocuGrid.trim_(docNo).replace(/^[#:\s]+/, '') : '';

  // --- dates
  var dateVal = DocuGrid.pickByKey_(pairs, /^(invoice|receipt|bill|statement|issue|issued|order)?\s*date$/i);
  if (!dateVal) {
    var mDate = s.match(/\b(?:date|dated|issued)\s*[:#]?\s*([A-Za-z0-9][A-Za-z0-9 ,.\-\/]{5,24})/i);
    if (mDate) dateVal = mDate[1];
  }
  fields.date = DocuGrid.parseDate(dateVal);
  if (!fields.date) {
    var dates = s.match(/\b(?:\d{4}[.\-\/]\d{1,2}[.\-\/]\d{1,2}|\d{1,2}[.\-\/]\d{1,2}[.\-\/]\d{4}|[A-Z][a-z]{2,8}\.?\s+\d{1,2},?\s+\d{4})\b/g) || [];
    for (var di = 0; di < dates.length; di++) {
      var pd = DocuGrid.parseDate(dates[di]);
      if (pd) { fields.date = pd; break; }
    }
  }

  var dueVal = DocuGrid.pickByKey_(pairs, /^(payment\s*)?due\s*date$|^due$|^due\s*on$/i);
  if (!dueVal) {
    var mDue = s.match(/\bdue(?:\s*date)?\b\s*[:\-]?\s*([A-Za-z0-9][A-Za-z0-9 ,.\-\/]{4,24})/i);
    if (mDue) dueVal = mDue[1];
  }
  fields.due_date = DocuGrid.parseDate(dueVal);

  // --- PO number
  var poVal = DocuGrid.pickByKey_(pairs, /^(p\.?\s*o\.?)(\s*(no\.?|number|num\.?|#))?$|^purchase\s*order(\s*(no\.?|number|num\.?|#))?$|^order\s*(no\.?|number|#)$/i);
  if (poVal) fields.po_number = DocuGrid.trim_(poVal);

  // --- bill to (next line after "Bill to")
  for (var bi = 0; bi < lines.length; bi++) {
    if (/^\s*bill(?:ed)?\s*to\s*:?\s*$/i.test(lines[bi])) {
      for (var bj = bi + 1; bj < lines.length && bj <= bi + 3; bj++) {
        if (DocuGrid.trim_(lines[bj])) { fields.bill_to = DocuGrid.trim_(lines[bj]).slice(0, 80); break; }
      }
      break;
    }
    var mBill = lines[bi].match(/^\s*bill(?:ed)?\s*to\s*[:\-]\s*(.+)$/i);
    if (mBill) { fields.bill_to = DocuGrid.trim_(mBill[1]).slice(0, 80); break; }
  }

  // --- amounts by key : value
  var subVal = DocuGrid.pickByKey_(pairs, /^(sub[\s\-]?total|net\s*amount|net\s*total|total\s*excl\.?.*|goods\s*total)$/i);
  if (subVal != null) fields.subtotal = DocuGrid.parseAmount(subVal);
  var taxVal = DocuGrid.pickByKey_(pairs, /^(tax|vat|gst|hst|sales\s*tax|vat\s*\(.*\)|tax\s*\(.*\)|부가세|세금)$/i);
  if (taxVal != null) fields.tax = DocuGrid.parseAmount(taxVal);
  var totalVal = null;
  for (var ti = pairs.length - 1; ti >= 0; ti--) {
    if (/^(grand\s*total|total\s*due|amount\s*due|total|balance\s*due|total\s*\(.*\)|total\s+incl\.?.*|합계|총액)$/i.test(pairs[ti].key)) {
      totalVal = pairs[ti].value;
      break;
    }
  }
  if (totalVal != null) fields.total = DocuGrid.parseAmount(totalVal);

  // --- amounts by regex fallback (labels without colon)
  var num = '([0-9$€£¥₩₹]?[\\s]?\\(?-?[0-9][0-9.,]*\\)?)';
  var gap = '[^0-9\\n]{0,80}?';
  if (fields.subtotal == null) {
    var ms = s.match(new RegExp('\\bsub[\\s\\-]*total\\b' + gap + num, 'i'));
    if (ms) fields.subtotal = DocuGrid.parseAmount(ms[1]);
  }
  if (fields.tax == null) {
    var mt = s.match(new RegExp('\\b(?:tax|vat|gst|hst)\\b(?:\\s*\\([^)\\n]{1,12}\\))?' + gap + num, 'i'));
    if (mt) fields.tax = DocuGrid.parseAmount(mt[1]);
  }
  if (fields.total == null) {
    var reTotal = new RegExp('\\b(grand\\s*total|total\\s*due|amount\\s*due|balance\\s*due|amount\\s*payable|total)\\b' + gap + num, 'ig');
    var mtc;
    while ((mtc = reTotal.exec(s)) !== null) {
      var v = DocuGrid.parseAmount(mtc[2]);
      if (v != null) fields.total = v; // keep the last (grand total sits at the bottom)
      if (reTotal.lastIndex === mtc.index) reTotal.lastIndex++;
    }
  }

  // --- currency (prefer symbols near the total line, then whole text)
  var curSource = '';
  if (fields.total != null) {
    var reCur = /[^\n]{0,40}(?:grand\s*total|total\s*due|amount\s*due|balance\s*due|amount\s*payable|total)\b[^\n]{0,40}/i;
    var mc = s.match(reCur);
    if (mc) curSource = mc[0];
  }
  fields.currency = DocuGrid.currencyFromText_(curSource, '') || DocuGrid.currencyFromText_(s, '');

  // --- vendor
  var vendor = DocuGrid.pickByKey_(pairs, /^(from|seller|vendor|supplier|merchant|company)$/i);
  if (!vendor) {
    for (var vi = 0; vi < lines.length; vi++) {
      var l = DocuGrid.trim_(lines[vi]);
      if (!l) continue;
      if (/^(tax\s+)?(invoice|receipt|bill|statement|credit\s+note)$/i.test(l)) continue;
      if (/^(invoice|receipt|statement)\b/i.test(l)) {
        // e.g. "INVOICE — Apex Design Studio" or "Invoice from Apex"
        var mV = l.match(/(?:invoice|receipt|statement)\s*(?:from|by|:|-|—)\s*(.+)$/i);
        if (mV) { vendor = DocuGrid.trim_(mV[1]); break; }
        continue;
      }
      if (/^(date|invoice|bill\s*to|ship\s*to|po\b|to|tel|phone|email|www)\b/i.test(l)) continue;
      if (/\b(inc|llc|ltd|co\.?|corp|gmbh|studio|company|supplies|services|cafe|store|market|shop|foundation|partners)\b/i.test(l) || vi === 0 || vi === 1) {
        vendor = l;
        break;
      }
    }
  }
  fields.vendor = DocuGrid.trim_(String(vendor || '').replace(/^(from|seller|vendor|supplier|merchant)\s*[:\-]\s*/i, '')).slice(0, 80);

  return fields;
};

/* ------------------------------------------------------------------ *
 * 5. Line items
 * ------------------------------------------------------------------ */

DocuGrid.extractLineItems = function (text) {
  var items = [];
  var lines = DocuGrid.cleanText(text).split('\n');
  var skipRe = /^(sub[\s\-]*total|subtotal|tax|vat|gst|hst|sales\s*tax|total|balance|amount\s*due|grand\s*total|discount|shipping|freight|delivery|amount\s*paid|payment|paid|change|cash|card|visa|mastercard|amex|invoice|receipt|bill\s*to|ship\s*to|date|page|thank|qty|quantity|description|item|unit\s*price|amount)\b/i;
  var addressRe = /\b(street|st\.?|avenue|ave\.?|road|rd\.?|boulevard|blvd|drive|dr\.?|lane|ln\.?|suite|ste\.?|floor|building|bldg|zip|postal)\b/i;
  var cityZipRe = /,\s*[A-Z]{2}\s+\d{5}\b/;
  var phoneRe = /^\+?\d[\d\s().\-]{7,}$/;

  for (var i = 0; i < lines.length; i++) {
    var line = DocuGrid.trim_(lines[i]);
    if (line.length < 4) continue;
    if (skipRe.test(line)) continue;
    if (line.indexOf('@') !== -1 || /https?:\/\//i.test(line)) continue;
    if (addressRe.test(line) || cityZipRe.test(line) || phoneRe.test(line)) continue;

    var parts = line.split(/\s+|\t/);
    var nums = [];
    var sawCurrencyOrDecimal = false;
    while (parts.length > 1) {
      var last = parts[parts.length - 1];
      var naked = last.replace(/^[$€£¥₩₹]/, '').replace(/[.,;:]$/, '');
      if (/^\(?-?\d+(?:[.,]\d+)*\)?$/.test(naked) || /^x\d+$/i.test(last)) {
        if (/[.,]/.test(naked) || /[$€£¥₩₹]/.test(last)) sawCurrencyOrDecimal = true;
        nums.unshift(naked);
        parts.pop();
      } else {
        break;
      }
    }
    if (!nums.length) continue;
    // A single integer at the end of a line (e.g. a postcode or a year) is not a line item.
    if (nums.length === 1 && !sawCurrencyOrDecimal) continue;

    var desc = DocuGrid.trim_(parts.join(' ')).replace(/[\-–—:]+$/, '').trim();
    if (!/[A-Za-z\u00C0-\u024F\uAC00-\uD7A3]/.test(desc) || desc.length < 2) continue;
    if (desc.length > 120) desc = desc.slice(0, 120);

    var qty = null, unit = null, amount = null;
    if (nums.length >= 4) {
      qty = DocuGrid.parseAmount(nums[0]);
      unit = DocuGrid.parseAmount(nums[1]);
      amount = DocuGrid.parseAmount(nums[nums.length - 1]);
    } else if (nums.length === 3) {
      qty = DocuGrid.parseAmount(nums[0]);
      unit = DocuGrid.parseAmount(nums[1]);
      amount = DocuGrid.parseAmount(nums[2]);
    } else if (nums.length === 2) {
      qty = DocuGrid.parseAmount(nums[0]);
      amount = DocuGrid.parseAmount(nums[1]);
      if (qty != null && amount != null && qty !== 0) unit = Math.round((amount / qty) * 100) / 100;
    } else {
      amount = DocuGrid.parseAmount(nums[0]);
      qty = 1;
      unit = amount;
    }
    if (amount == null) continue;
    items.push({ description: desc, qty: qty, unit_price: unit, amount: amount });
  }
  return items;
};

/* ------------------------------------------------------------------ *
 * 6. Doc type detection + main entry
 * ------------------------------------------------------------------ */

DocuGrid.detectDocType = function (text) {
  var s = String(text || '');
  var bank = (s.match(/\b(bank|account)\s*statement\b|\bstatement\s*period\b|\bopening\s*balance\b|\bclosing\s*balance\b|\btransaction\s*date\b|\bwithdrawals?\b|\bdeposits?\b|\bdebits?\b|\bcredits?\b/gi) || []).length;
  if (/\bdebit\b/i.test(s) && /\bbalance\b/i.test(s) && /\bdate\b/i.test(s)) bank += 2;
  var inv = (s.match(/\btax\s*invoice\b|\binvoice\s*(no\.?|number|#|date)?\b|\bamount\s*due\b|\bbill\s*to\b|\bdue\s*date\b/gi) || []).length;
  var rec = (s.match(/\breceipt\b|\bthank\s+you\b|\bcash\b|\bchange\b/gi) || []).length;
  if (bank >= 2 && bank >= inv && bank >= rec) return 'bank_statement';
  if (inv >= 1 && inv >= rec) return 'invoice';
  if (rec >= 1) return 'receipt';
  return 'table';
};

/**
 * Main entry: parse a document's text into structured data.
 * docType: 'auto' | 'invoice' | 'receipt' | 'bank_statement' | 'table'
 */
DocuGrid.parseDocumentText = function (text, docType, fileName) {
  var s = DocuGrid.cleanText(text);
  var warnings = [];
  if (s.length > DocuGrid.LIMITS.MAX_TEXT_CHARS) {
    s = s.slice(0, DocuGrid.LIMITS.MAX_TEXT_CHARS);
    warnings.push('Text was truncated to ' + DocuGrid.LIMITS.MAX_TEXT_CHARS + ' characters.');
  }
  var detected = DocuGrid.detectDocType(s);
  var type = (docType && docType !== 'auto') ? docType : detected;
  var out = {
    docType: type,
    detectedType: detected,
    fileName: fileName || '',
    fields: null,
    items: [],
    table: null,
    warnings: warnings,
    charCount: s.length
  };

  if (type === 'invoice' || type === 'receipt') {
    out.fields = DocuGrid.extractFields(s, type);
    out.items = DocuGrid.extractLineItems(s);
    var hasNumbers = out.fields.total != null || out.fields.subtotal != null || out.items.length > 0;
    if (!hasNumbers) {
      out.table = DocuGrid.parseTableLines(s);
      if (out.table && out.table.rows.length) {
        warnings.push('No invoice totals or line items were found, so the text was read as a plain table.');
      } else {
        warnings.push('No totals, line items or table rows were found in this document.');
      }
    }
  } else {
    out.table = DocuGrid.parseTableLines(s);
    if (!out.table.rows.length) warnings.push('No table rows were found in this document.');
    if (type === 'bank_statement' && out.table.rows.length) {
      warnings.push('Check the column mapping below before inserting a bank statement.');
    }
  }
  return out;
};

/* ------------------------------------------------------------------ *
 * 7. Sheet payload building + sanitising
 * ------------------------------------------------------------------ */

/** Make a value safe for a Sheet cell (also blocks CSV/formula injection). */
DocuGrid.sanitizeCell = function (value) {
  if (value == null) return '';
  if (typeof value === 'number') return isFinite(value) ? value : '';
  if (typeof value === 'boolean') return value;
  var s = String(value);
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  s = DocuGrid.trim_(s.replace(/\r\n?/g, '\n'));
  if (s.length > DocuGrid.LIMITS.MAX_CELL_CHARS) s = s.slice(0, DocuGrid.LIMITS.MAX_CELL_CHARS);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return s;
};

/** Convert table cells to numbers / ISO dates based on the column header. */
DocuGrid.convertTableValue_ = function (header, value) {
  if (typeof value !== 'string') return value;
  var h = String(header == null ? '' : header);
  var v = DocuGrid.trim_(value);
  if (!v) return value;
  if (/(date|일자|날짜|거래일)/i.test(h)) {
    var d = DocuGrid.parseDate(v);
    return d || value;
  }
  var isNumCol = /(amount|total|tax|subtotal|price|qty|quantity|debit|credit|balance|unit|net|gross|vat|fee|discount|금액|합계|총액|수량|단가)/i.test(h);
  var isIdCol = /(no\.?$|number|num\b|#|\bid\b|code|account|zip|postal|phone|tel|year|ref)/i.test(h);
  if (isNumCol && !isIdCol) {
    var n = DocuGrid.parseAmount(v);
    if (n !== null) return n;
  }
  if (!isNumCol && !isIdCol && /^\(?-?[$€£¥₩₹]?\s?\d{1,3}(,\d{3})*(\.\d+)?\)?$/.test(v)) {
    var n2 = DocuGrid.parseAmount(v);
    if (n2 !== null) return n2;
  }
  return value;
};

/**
 * Apply optional per-column include/exclude and header renames to a built table.
 * edits: { include: [bool, ...], names: [string, ...] } indexed by original column.
 *   - include[c] === false drops column c (missing / null entries are treated as included).
 *   - names[c] replaces the header for column c when non-empty after trim (otherwise unchanged).
 * Both arrays are optional; an absent or non-array value leaves that part untouched.
 */
DocuGrid.applyColumnEdits_ = function (headers, rows, edits) {
  var include = (edits && Array.isArray(edits.include)) ? edits.include : null;
  var names = (edits && Array.isArray(edits.names)) ? edits.names : null;
  if (!include && !names) return { headers: headers.slice(), rows: rows.slice() };
  var keep = [], outHeaders = [];
  for (var c = 0; c < headers.length; c++) {
    var inc = true;
    if (include && c < include.length && include[c] !== null && include[c] !== undefined) inc = !!include[c];
    if (!inc) continue;
    var name = headers[c];
    if (names && c < names.length && names[c] !== null && names[c] !== undefined) {
      var renamed = DocuGrid.trim_(String(names[c]));
      if (renamed) name = renamed;
    }
    keep.push(c);
    outHeaders.push(name);
  }
  var outRows = [];
  for (var r = 0; r < rows.length; r++) {
    var src = rows[r] || [], row = [];
    for (var k = 0; k < keep.length; k++) row.push(src[keep[k]]);
    outRows.push(row);
  }
  return { headers: outHeaders, rows: outRows };
};

DocuGrid.buildSheetPayload = function (parsed, opts) {
  opts = opts || {};
  var mode = opts.mode || 'auto';
  var sourceName = opts.sourceName || (parsed && parsed.fileName) || '';
  var headers = [], rows = [], chosen = mode;

  if (!parsed || typeof parsed !== 'object') return { headers: [], rows: [], mode: 'empty', warnings: ['Nothing to insert.'] };

  if ((parsed.docType === 'invoice' || parsed.docType === 'receipt') && parsed.fields) {
    var f = parsed.fields;
    var items = parsed.items || [];
    if (chosen === 'auto') chosen = (f.total != null || f.document_no || f.vendor) ? 'summary' : (items.length ? 'items' : 'table');
    if (chosen === 'summary') {
      headers = ['Date', 'Document No', 'Vendor', 'Currency', 'Subtotal', 'Tax', 'Total', 'Due Date', 'Source File'];
      rows = [[f.date || '', f.document_no || '', f.vendor || '', f.currency || '',
        f.subtotal == null ? '' : f.subtotal, f.tax == null ? '' : f.tax,
        f.total == null ? '' : f.total, f.due_date || '', sourceName]];
    } else if (chosen === 'items' && items.length) {
      headers = ['Date', 'Document No', 'Vendor', 'Description', 'Qty', 'Unit Price', 'Amount', 'Currency', 'Source File'];
      for (var i = 0; i < items.length; i++) {
        rows.push([f.date || '', f.document_no || '', f.vendor || '', items[i].description,
          items[i].qty == null ? '' : items[i].qty,
          items[i].unit_price == null ? '' : items[i].unit_price,
          items[i].amount == null ? '' : items[i].amount,
          f.currency || '', sourceName]);
      }
    } else {
      chosen = 'table';
    }
  }

  if (chosen === 'table') {
    var tbl = parsed.table;
    if (!tbl || !tbl.headers || !tbl.headers.length) {
      return { headers: [], rows: [], mode: 'table', warnings: ['No table rows were found in this document.'] };
    }
    headers = tbl.headers.slice();
    rows = tbl.rows.map(function (r) { return r.slice(); });
    for (var rr = 0; rr < rows.length; rr++) {
      for (var cc = 0; cc < rows[rr].length; cc++) {
        rows[rr][cc] = DocuGrid.convertTableValue_(headers[cc], rows[rr][cc]);
      }
    }
  }

  var warnings = [];
  // Clean headers first so column edits act on readable names.
  headers = headers.map(function (h, idx) { return DocuGrid.trim_(h) || ('Column ' + (idx + 1)); });

  // Optional per-column include/exclude + header rename (sidebar preview editor).
  // Backwards compatible: without opts.columnEdits the output is exactly as before.
  if (opts.columnEdits && typeof opts.columnEdits === 'object') {
    var edited = DocuGrid.applyColumnEdits_(headers, rows, opts.columnEdits);
    headers = edited.headers;
    rows = edited.rows;
    if (!headers.length) {
      warnings.push('No columns were selected.');
      return { headers: [], rows: [], mode: chosen, warnings: warnings };
    }
  }

  // Width cap
  if (headers.length > DocuGrid.LIMITS.MAX_COLS) {
    headers = headers.slice(0, DocuGrid.LIMITS.MAX_COLS);
    rows = rows.map(function (r) { return r.slice(0, DocuGrid.LIMITS.MAX_COLS); });
    warnings.push('Columns were limited to ' + DocuGrid.LIMITS.MAX_COLS + '.');
  }
  if (rows.length > DocuGrid.LIMITS.MAX_ROWS) {
    rows = rows.slice(0, DocuGrid.LIMITS.MAX_ROWS);
    warnings.push('Rows were limited to ' + DocuGrid.LIMITS.MAX_ROWS + '.');
  }

  // Sanitise headers (formula injection through CSV headers or renamed headers)
  // + pad/trim rows to header width, then sanitise each cell.
  headers = headers.map(function (h, idx) {
    var hv = DocuGrid.sanitizeCell(h);
    return hv === '' ? ('Column ' + (idx + 1)) : String(hv);
  });
  var width = headers.length;
  var outRows = [];
  for (var r = 0; r < rows.length; r++) {
    var row = rows[r] || [];
    var blank = true;
    var cleanRow = [];
    for (var c = 0; c < width; c++) {
      var v = DocuGrid.sanitizeCell(row[c]);
      if (v !== '') blank = false;
      cleanRow.push(v);
    }
    if (!blank) outRows.push(cleanRow);
  }
  return { headers: headers, rows: outRows, mode: chosen, warnings: warnings };
};
