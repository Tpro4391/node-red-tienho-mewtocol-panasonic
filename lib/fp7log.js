'use strict';
/**
 * FP7 data logging files (SD card, CSV) -> records, and record selection for back-filling.
 *
 * File layout written by the FP7 logging function (one file per day, e.g. kW_Tram1261218_001500.csv):
 *   row 0   "Date","Time",1,2,3 ...          column numbers
 *   row 1   ,,"PM-MDB-1-1-1.1",...           data names  (= Device name of the tag)
 *   row 2   ,,comment,...
 *   row 3   ,,MOMENT,...                     sampling
 *   row 4   ,,SF,...                         data type
 *   row 5   ,,kW,...                         unit        (= key: kWh, kW, U1 ...)
 *   row 6+  2026/12/18,00:15:00,  0.663,...  records (PLC local time)
 */
const { splitCsvLine } = require('./fp7');

const DATE_RE = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/;
const TIME_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;

/** Parse "+07:00", "7", "-5:30", "420" (minutes) -> minutes east of UTC. */
function parseUtcOffset(v) {
    if (v === undefined || v === null || v === '') return 420;
    if (typeof v === 'number') return Math.abs(v) > 24 ? v : v * 60;
    const s = String(v).trim().replace(/^UTC|^GMT/i, '');
    const m = /^([+-])?(\d{1,2})(?::?(\d{2}))?$/.exec(s);
    if (m) return (m[1] === '-' ? -1 : 1) * (parseInt(m[2], 10) * 60 + (m[3] ? parseInt(m[3], 10) : 0));
    const n = parseInt(s, 10);
    return Number.isFinite(n) ? n : 420;
}

/** PLC local date/time -> epoch ms. */
function localToTs(y, mo, d, h, mi, s, offsetMin) {
    return Date.UTC(y, mo - 1, d, h, mi, s || 0) - offsetMin * 60000;
}

function pad(n) { return (n < 10 ? '0' : '') + n; }

/** epoch ms -> "YYYY-MM-DD HH:MM:SS" in PLC local time. */
function tsToLocal(ts, offsetMin) {
    const d = new Date(ts + offsetMin * 60000);
    return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) + ' ' +
        pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds());
}

/** "2026-12-18 00:15", "2026/12/18 00:15:00", epoch ms, Date -> epoch ms (local strings use the PLC offset). */
function parseTime(v, offsetMin) {
    if (v === undefined || v === null || v === '') return null;
    if (v instanceof Date) return v.getTime();
    if (typeof v === 'number') return v;
    const s = String(v).trim();
    if (/^\d{10,}$/.test(s)) return parseInt(s, 10) * (s.length <= 10 ? 1000 : 1);
    const m = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
    if (m) return localToTs(+m[1], +m[2], +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0), offsetMin);
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : null;
}

/**
 * Date in a log file name: "...YYMMDD_HHMMSS.csv" (FP7 default) or "...YYYYMMDD...".
 * @returns {{y,m,d,day:number}|null}  day = days since 1970 (for comparisons)
 */
function fileDate(name) {
    const base = String(name).split('/').pop();
    let m = /(\d{2})(\d{2})(\d{2})_(\d{6})\.csv$/i.exec(base);
    let y, mo, d;
    if (m) { y = 2000 + +m[1]; mo = +m[2]; d = +m[3]; } else if ((m = /(20\d{2})(\d{2})(\d{2})\D*\.csv$/i.exec(base))) { y = +m[1]; mo = +m[2]; d = +m[3]; } else return null;
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    return { y, m: mo, d, day: Math.floor(Date.UTC(y, mo - 1, d) / 86400000) };
}

/** Day number (days since 1970) of an epoch ms in PLC local time. */
function localDay(ts, offsetMin) { return Math.floor((ts + offsetMin * 60000) / 86400000); }

/**
 * Parse one logging CSV file.
 * @returns {{columns:Array<{col,no,name,comment,unit,type,sampling}>, records:Array<{ts,time,values:number[]}>, partial:boolean}}
 */
function parseLogCsv(text, opts) {
    opts = opts || {};
    const offset = parseUtcOffset(opts.utcOffset);
    text = Buffer.isBuffer(text) ? text.toString(opts.encoding || 'latin1') : String(text);
    text = text.replace(/^\uFEFF/, '').replace(/^ï»¿/, '');
    // the PLC may be writing the file right now: ignore an unterminated last line
    let partial = false;
    if (!/\n$/.test(text)) {
        const k = text.lastIndexOf('\n');
        if (k >= 0 && DATE_RE.test(splitCsvLine(text.slice(k + 1), ',')[0].trim())) { text = text.slice(0, k + 1); partial = true; }
    }
    const lines = text.split(/\r?\n/);
    const rows = [];
    let first = -1;
    for (const line of lines) {
        if (!line.trim()) continue;
        const r = splitCsvLine(line, ',').map(c => c.trim());
        if (first < 0 && DATE_RE.test(r[0])) first = rows.length;
        rows.push(r);
    }
    if (first < 0) first = rows.length;
    const head = rows.slice(0, first);
    const width = Math.max(0, ...rows.slice(0, Math.max(first, 1)).map(r => r.length));
    const at = (r, c) => (r && r[c] !== undefined ? r[c] : '');
    const nos = head[0] || [];
    const names = head.length > 1 ? head[1] : [];
    const unitRow = head.length >= 3 ? head[head.length - 1] : [];
    const columns = [];
    for (let c = 2; c < width; c++) {
        columns.push({
            col: c,
            no: at(nos, c),
            name: at(names, c) || 'col' + at(nos, c) || 'col' + c,
            comment: head.length > 3 ? at(head[2], c) : '',
            sampling: head.length > 4 ? at(head[3], c) : '',
            type: head.length > 5 ? at(head[4], c) : '',
            unit: at(unitRow, c)
        });
    }
    const records = [];
    for (const r of rows.slice(first)) {
        const dm = DATE_RE.exec(r[0]);
        const tm = TIME_RE.exec(r[1] || '');
        if (!dm || !tm) continue;
        const ts = localToTs(+dm[1], +dm[2], +dm[3], +tm[1], +tm[2], +(tm[3] || 0), offset);
        const values = columns.map(col => {
            const s = r[col.col];
            if (s === undefined || s === '') return null;
            const v = Number(s);
            return Number.isFinite(v) ? v : null;
        });
        records.push({ ts, time: tsToLocal(ts, offset), values });
    }
    return { columns, records, partial };
}

/**
 * Turn the records of several files into one record per timestamp.
 * files: [{ name, columns, records }] -> [{ ts, time, points: [{device, key, unit, value, file}] }] sorted by ts.
 * keyMap renames keys (unit / key name): { "kW": "power", "PM-1.kWh": "e" }.
 */
function mergeRecords(files, opts) {
    opts = opts || {};
    const keyMap = opts.keyMap || {};
    const from = opts.from === undefined || opts.from === null ? -Infinity : opts.from;   // exclusive
    const to = opts.to === undefined || opts.to === null ? Infinity : opts.to;             // inclusive
    const byTs = new Map();
    for (const f of files) {
        const cols = f.columns.map((c) => {
            const key0 = c.unit || 'value';
            const cands = [c.name + '.' + key0, key0];
            let key = key0;
            for (const k of cands) if (Object.prototype.hasOwnProperty.call(keyMap, k)) { key = keyMap[k]; break; }
            return { device: c.name, key, unit: c.unit };
        });
        for (const r of f.records) {
            if (!(r.ts > from && r.ts <= to)) continue;
            let rec = byTs.get(r.ts);
            if (!rec) byTs.set(r.ts, (rec = { ts: r.ts, time: r.time, points: [], seen: new Set() }));
            r.values.forEach((v, i) => {
                const c = cols[i];
                const id = c.device + '\u0000' + c.key + '\u0000' + f.name + '\u0000' + i;
                if (rec.seen.has(id)) return; // same file listed twice
                rec.seen.add(id);
                rec.points.push({ device: c.device, key: c.key, unit: c.unit, value: v, file: f.name });
            });
        }
    }
    const out = [...byTs.values()].sort((a, b) => a.ts - b.ts);
    for (const r of out) delete r.seen;
    return out;
}

/**
 * Payload of one record, same formats as the FP7 tags node:
 *   device       { "PM-1": { "kW": 1.2, "kWh": 120 } }
 *   thingsboard  { "PM-1": [ { ts, values: { "kW": 1.2 } } ] }
 *   flat         { "PM-1.kW": 1.2 }
 *   list         [ { device, key, unit, value, ts, time } ]
 * A key that appears twice for one device (two columns with the same name and unit) becomes key_2.
 */
function recordPayload(rec, opts) {
    opts = opts || {};
    const format = opts.format || 'device';
    if (format === 'list') return rec.points.map(p => ({ device: p.device, key: p.key, unit: p.unit, value: p.value, ts: rec.ts, time: rec.time }));
    const devices = {};
    for (const p of rec.points) {
        const dev = devices[p.device] || (devices[p.device] = {});
        let key = p.key;
        if (Object.prototype.hasOwnProperty.call(dev, key)) {
            let n = 2;
            while (Object.prototype.hasOwnProperty.call(dev, key + '_' + n)) n++;
            key = key + '_' + n;
        }
        dev[key] = p.value;
    }
    if (format === 'flat') {
        const flat = {};
        for (const [d, vals] of Object.entries(devices)) for (const [k, v] of Object.entries(vals)) flat[d + (opts.separator || '.') + k] = v;
        return flat;
    }
    if (format === 'thingsboard') {
        const out = {};
        for (const [d, vals] of Object.entries(devices)) out[d] = [{ ts: rec.ts, values: vals }];
        return out;
    }
    return devices;
}

/** Several records in one payload (batch output). ThingsBoard: one array per device; others: array of {ts, time, payload}. */
function batchPayload(records, opts) {
    opts = opts || {};
    if ((opts.format || 'device') === 'thingsboard') {
        const out = {};
        for (const r of records) for (const [d, arr] of Object.entries(recordPayload(r, opts))) (out[d] || (out[d] = [])).push(arr[0]);
        return out;
    }
    return records.map(r => ({ ts: r.ts, time: r.time, payload: recordPayload(r, opts) }));
}

/**
 * Files that may hold records in (from, to]: a day's file starts after midnight and ends with the
 * 00:00 record of the next day, so the file of the day before `from` is included too.
 * Files without a date in their name are always included.
 */
function selectFiles(names, from, to, offsetMin, filter) {
    const re = filter instanceof RegExp ? filter : null;
    const sub = !re && filter ? String(filter).toLowerCase() : '';
    const d0 = Number.isFinite(from) ? localDay(from, offsetMin) - 1 : -Infinity;
    const d1 = Number.isFinite(to) ? localDay(to, offsetMin) : Infinity;
    return names.filter((n) => {
        if (!/\.csv$/i.test(n)) return false;
        if (re && !re.test(n)) return false;
        if (sub && !n.toLowerCase().includes(sub)) return false;
        const fd = fileDate(n);
        return !fd || (fd.day >= d0 && fd.day <= d1);
    }).sort((a, b) => {
        const fa = fileDate(a), fb = fileDate(b);
        return (fa ? fa.day : 0) - (fb ? fb.day : 0) || (a < b ? -1 : a > b ? 1 : 0);
    });
}

/** "kW_Tram1*" style wildcard or /regex/ text -> RegExp | substring. */
function parseFilter(v) {
    const s = String(v || '').trim();
    if (!s) return '';
    const m = /^\/(.+)\/([i]*)$/.exec(s);
    if (m) return new RegExp(m[1], m[2] || 'i');
    if (/[*?]/.test(s)) return new RegExp('^' + s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
    return s;
}

module.exports = {
    parseUtcOffset, localToTs, tsToLocal, parseTime, fileDate, localDay,
    parseLogCsv, mergeRecords, recordPayload, batchPayload, selectFiles, parseFilter
};
