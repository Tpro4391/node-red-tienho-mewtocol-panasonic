'use strict';
// FP7 SD-card data logging files: CSV parser, FTP client, log sync node
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('../lib/fp7log');
const { FtpClient, ping } = require('../lib/ftp');
const MockFTP = require('./mock-ftp');

const SAMPLE = fs.readFileSync(path.join(__dirname, 'fixtures', 'kW_Tram1261218_001500.csv'), 'latin1');
const VN = 420;   // UTC+07:00

/** Small log file like the FP7 writes: 2 devices, unit row = key. */
function miniLog(day, unit, rows) {
    const head = '"Date","Time",1,2\r\n,,"PM-1","PM-2"\r\n,,,\r\n,,MOMENT,MOMENT\r\n,,SF,SF\r\n,,' + unit + ',' + unit + '\r\n';
    return head + rows.map(r => day + ',' + r[0] + ',' + String(r[1]).padStart(13) + ',' + String(r[2]).padStart(13)).join('\r\n') + '\r\n';
}

test('parse the FP7 logging CSV (sample file)', () => {
    const p = L.parseLogCsv(SAMPLE, { utcOffset: '+07:00' });
    assert.equal(p.columns.length, 216);
    assert.deepEqual(p.columns[0], { col: 2, no: '1', name: 'PM-MDB-1-1-1.1', comment: '', sampling: 'MOMENT', type: 'SF', unit: 'kW' });
    assert.equal(p.records.length, 96);
    assert.equal(p.records[0].time, '2026-12-18 00:15:00');
    assert.equal(p.records[0].ts, Date.UTC(2026, 11, 17, 17, 15));
    assert.deepEqual(p.records[0].values.slice(0, 3), [0.663, 1.477, -4.005]);
    assert.equal(p.records[95].time, '2026-12-19 00:00:00');
    assert.equal(p.partial, false);
    // duplicate column name + unit -> kW_2
    const rec = L.mergeRecords([Object.assign({ name: 'f' }, p)], { from: L.parseTime('2026-12-18 23:45', VN) });
    assert.equal(rec.length, 1);
    const pay = L.recordPayload(rec[0]);
    assert.deepEqual(pay['OCV2-200V-22'], { kW: 0, kW_2: 0.009 });
    assert.equal(pay['PM-MDB-1-1-1.1'].kW, 7.168);
});

test('unterminated last line (file being written) is ignored', () => {
    const t = miniLog('2026/12/18', 'kW', [['00:15:00', 1, 2], ['00:30:00', 3, 4]]) + '2026/12/18,00:45:00,     5';
    const p = L.parseLogCsv(t, { utcOffset: VN });
    assert.equal(p.records.length, 2);
    assert.equal(p.partial, true);
});

test('time helpers, file dates and file selection', () => {
    assert.equal(L.parseUtcOffset('+07:00'), 420);
    assert.equal(L.parseUtcOffset('-5:30'), -330);
    assert.equal(L.parseUtcOffset('UTC+7'), 420);
    assert.equal(L.parseTime('2026-12-18 08:00', VN), Date.UTC(2026, 11, 18, 1, 0));
    assert.equal(L.parseTime('2026/12/18', VN), Date.UTC(2026, 11, 17, 17, 0));
    assert.equal(L.parseTime(1234567890000, VN), 1234567890000);
    assert.deepEqual(L.fileDate('kW_Tram1261218_001500.csv'), { y: 2026, m: 12, d: 18, day: 20805 });
    const names = ['kW_Tram1261216_001500.csv', 'kW_Tram1261217_001500.csv', 'kW_Tram1261218_001500.csv', 'kWh_Tram1261218_001500.csv', 'readme.txt', 'nodate.csv'];
    // a gap 18/12 08:00 -> 10:00 needs the file of 18/12 (and 17/12, whose last record is 18/12 00:00)
    assert.deepEqual(L.selectFiles(names, L.parseTime('2026-12-18 08:00', VN), L.parseTime('2026-12-18 10:00', VN), VN, L.parseFilter('kW_*')),
        ['kW_Tram1261217_001500.csv', 'kW_Tram1261218_001500.csv']);
    assert.equal(L.selectFiles(names, null, null, VN, '').length, 5);
    assert.ok(L.parseFilter('/^kWh/').test('kWh_Tram1.csv'));
});

test('merge several files: one record per time, keys from the unit row', () => {
    const a = Object.assign({ name: 'kW' }, L.parseLogCsv(miniLog('2026/12/18', 'kW', [['00:15:00', 1.5, 2.5], ['00:30:00', 3, 4]]), { utcOffset: VN }));
    const b = Object.assign({ name: 'kWh' }, L.parseLogCsv(miniLog('2026/12/18', 'kWh', [['00:15:00', 100, 200], ['00:30:00', 101, 201]]), { utcOffset: VN }));
    const recs = L.mergeRecords([a, b], { keyMap: { kW: 'power', 'PM-2.kWh': 'energy' } });
    assert.equal(recs.length, 2);
    assert.deepEqual(L.recordPayload(recs[0]), { 'PM-1': { power: 1.5, kWh: 100 }, 'PM-2': { power: 2.5, energy: 200 } });
    assert.deepEqual(L.recordPayload(recs[1], { format: 'flat' }), { 'PM-1.power': 3, 'PM-1.kWh': 101, 'PM-2.power': 4, 'PM-2.energy': 201 });
    const tb = L.batchPayload(recs, { format: 'thingsboard' });
    assert.equal(tb['PM-1'].length, 2);
    assert.equal(tb['PM-1'][1].ts, L.parseTime('2026-12-18 00:30', VN));
    assert.equal(L.recordPayload(recs[0], { format: 'list' })[0].time, '2026-12-18 00:15:00');
    assert.equal(L.mergeRecords([a], { from: recs[0].ts }).length, 1);         // from is exclusive
});

test('FTP client: passive, active, LIST fallback, wrong password', async () => {
    const ftp = new MockFTP();
    ftp.files['/LOG1/kW_Tram1261218_001500.csv'] = SAMPLE;
    ftp.files['/LOG1/other.txt'] = 'x';
    const port = await ftp.listen();
    try {
        for (const active of [false, true]) {
            const c = new FtpClient({ host: '127.0.0.1', port, user: 'admin', password: 'Amitech@123', timeout: 3000, active });
            await c.connect();
            assert.deepEqual((await c.list('/LOG1')).sort(), ['kW_Tram1261218_001500.csv', 'other.txt']);
            assert.equal(await c.size('/LOG1/kW_Tram1261218_001500.csv'), Buffer.byteLength(SAMPLE));
            assert.equal(await c.size('/LOG1/none.csv'), null);
            assert.equal((await c.download('/LOG1/kW_Tram1261218_001500.csv')).toString('latin1'), SAMPLE);
            await c.quit();
        }
        ftp.opts.nlst = false;
        const c = new FtpClient({ host: '127.0.0.1', port, user: 'admin', password: 'Amitech@123', timeout: 3000 });
        await c.connect();
        assert.ok((await c.list('/LOG1')).includes('kW_Tram1261218_001500.csv'));
        await c.quit();
        const bad = new FtpClient({ host: '127.0.0.1', port, user: 'admin', password: 'wrong', timeout: 3000 });
        await assert.rejects(bad.connect(), /login failed/);
        bad.destroy();
        assert.equal(await ping('127.0.0.1', port, 2000), true);
        assert.ok(!ftp.log.some(l => l.includes('Amitech')), 'password never logged');
    } finally {
        await ftp.close();
    }
    assert.equal(await ping('127.0.0.1', port, 1000), false);
});

/* ------------------------------------------------------------------ Node-RED node */
const helper = require('node-red-node-test-helper');
helper.init(require.resolve('node-red'));
const syncNode = require('../mewtocol/mewtocol-fp7-logsync.js');

function nodeDef(port, extra) {
    return Object.assign({
        id: 's1', type: 'mewtocol-fp7-logsync', host: '127.0.0.1', ftpport: String(port), folders: '/LOG1', filter: 'kW_Tram1*',
        mode: 'gap', interval: '0', mingap: '120', overlap: '0', maxdays: '400', utcoffset: '+07:00', output: 'record',
        format: 'device', timeout: '3000', wires: [['out'], ['sum']]
    }, extra);
}

async function withFlow(port, extra, state, fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp7log-'));
    if (state) {
        fs.mkdirSync(path.join(dir, 'mewtocol-fp7-logsync'));
        fs.writeFileSync(path.join(dir, 'mewtocol-fp7-logsync', '127.0.0.1_s1.json'), JSON.stringify(state));
    }
    await new Promise(r => helper.startServer(r));
    helper.settings({ userDir: dir });
    try {
        await helper.load(syncNode, [nodeDef(port, extra), { id: 'out', type: 'helper' }, { id: 'sum', type: 'helper' }],
            { s1: { user: 'admin', password: 'Amitech@123' } });
        const out = [], sum = [];
        helper.getNode('out').on('input', m => out.push(m));
        helper.getNode('sum').on('input', m => sum.push(m));
        await fn(helper.getNode('s1'), out, sum, dir);
    } finally {
        await helper.unload();
        await new Promise(r => helper.stopServer(r));
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

const until = async (cond, ms) => { const t = Date.now(); while (!cond()) { if (Date.now() - t > (ms || 4000)) throw new Error('timeout'); await new Promise(r => setTimeout(r, 20)); } };

test('log sync node, gap mode: Node-RED was down -> records of the outage are sent', async () => {
    const ftp = new MockFTP();
    ftp.files['/LOG1/kW_Tram1261218_001500.csv'] = SAMPLE;
    ftp.files['/LOG1/kWh_Tram1261218_001500.csv'] = miniLog('2026/12/18', 'kWh', [['23:45:00', 1, 2]]);
    const port = await ftp.listen();
    try {
        const lastOk = L.parseTime('2026-12-18 23:20', VN);
        await withFlow(port, {}, { lastOk, down: false, gaps: [] }, async (n, out, sum, dir) => {
            n.receive({ topic: 'online' });
            await until(() => sum.length >= 1);
            assert.equal(sum[0].topic, 'fp7log/sync', JSON.stringify(sum[0].payload));
            assert.deepEqual(out.map(m => m.time), ['2026-12-18 23:30:00', '2026-12-18 23:45:00', '2026-12-19 00:00:00']);
            assert.equal(out[0].payload['PM-MDB-1-1-1.1'].kW, 7.24);
            assert.equal(out[0].timestamp, L.parseTime('2026-12-18 23:30', VN));
            assert.equal(out[0].backfill, true);
            assert.equal(out[2].fp7log.count, 3);
            assert.equal(sum[0].payload.records, 3);
            const st = JSON.parse(fs.readFileSync(path.join(dir, 'mewtocol-fp7-logsync', '127.0.0.1_s1.json'), 'utf8'));
            assert.deepEqual([st.down, st.gaps.length], [false, 0]);
            assert.ok(st.lastOk > lastOk);

            // a second check without outage sends nothing
            out.length = 0; sum.length = 0;
            n.receive({});
            await new Promise(r => setTimeout(r, 300));
            assert.equal(out.length, 0);

            // link reported down (error output of the FP7 tags node), short outage -> ignored
            n.receive({ error: 'timeout' });
            n.receive({ topic: 'online' });
            await new Promise(r => setTimeout(r, 300));
            assert.equal(out.length, 0);

            // manual back-fill of a time range (kW + kWh merged at 23:45)
            n.receive({ from: '2026-12-18 23:30', to: '2026-12-18 23:45' });
            await until(() => sum.length >= 1);
            assert.equal(out.length, 1);
            assert.deepEqual(out[0].payload['PM-1'], undefined);   // filter kW_Tram1* excludes the kWh file
        });
    } finally {
        await ftp.close();
    }
});

test('log sync node, all mode + batch ThingsBoard output; PLC offline keeps the gap', async () => {
    const ftp = new MockFTP();
    ftp.files['/LOG1/kW_Tram1261218_001500.csv'] = miniLog('2026/12/18', 'kW', [['00:15:00', 1, 2], ['00:30:00', 3, 4]]);
    const port = await ftp.listen();
    try {
        await withFlow(port, { mode: 'all', output: 'batch', format: 'thingsboard', filter: '' }, { cursor: L.parseTime('2026-12-18 00:15', VN) }, async (n, out, sum) => {
            n.receive({});
            await until(() => sum.length >= 1);
            assert.equal(out.length, 1);
            assert.deepEqual(out[0].payload['PM-1'], [{ ts: L.parseTime('2026-12-18 00:30', VN), values: { kW: 3 } }]);
            assert.equal(n.state.cursor, L.parseTime('2026-12-18 00:30', VN));
            // new record appended by the PLC
            ftp.files['/LOG1/kW_Tram1261218_001500.csv'] += '2026/12/18,00:45:00,            5,            6\r\n';
            n.receive({});
            await until(() => sum.length >= 2);
            assert.equal(out.length, 2);
            assert.equal(out[1].records, 1);
            assert.equal(out[1].payload['PM-2'][0].values.kW, 6);
        });
    } finally {
        await ftp.close();
    }
    // FTP server gone: gap mode marks the PLC offline, nothing is lost
    await withFlow(port, {}, { lastOk: Date.now() - 1000, gaps: [] }, async (n, out) => {
        n.receive({});
        await until(() => n.state.down === true);
        assert.equal(out.length, 0);
    });
});
