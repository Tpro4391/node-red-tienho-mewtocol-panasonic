'use strict';
// Standard map v3 / V4 (DT = 1000 + k * N): FC03/FC04, REAL scales, status 2, calculated tags (Port = CALC)
const test = require('node:test');
const assert = require('node:assert/strict');
const MockPLC = require('./mock-plc');
const MewtocolClient = require('../lib/client');
const FP7 = require('../lib/fp7');

function putReal(D, base, i, v) {
    const b = Buffer.alloc(4); b.writeFloatLE(v);
    D[base + 2 * i] = b.readUInt16LE(0); D[base + 2 * i + 1] = b.readUInt16LE(2);
}

/** tags: { index, name, key, value, status, port, id, fc, addr, type, scale } */
function loadV3(plc, n, tags) {
    const M = FP7.standardMap(n);
    const D = plc.mem.D;
    for (let i = 0; i < n; i++) { D[M.keys + i] = 0xFFFF; D[M.status + i] = 0xFFFF; putReal(D, M.scales, i, 1); }
    for (const t of tags) {
        const i = t.index;
        D[M.actives + i] = 1; D[M.ports + i] = t.port || 1; D[M.idModbus + i] = t.id || 0; D[M.addrs + i] = t.addr || 0;
        D[M.fcodes + i] = t.fc || 3; D[M.types + i] = t.type || 5; D[M.swaps + i] = 0;
        D[M.keys + i] = t.key & 0xFFFF; D[M.status + i] = t.status & 0xFFFF;
        putReal(D, M.scales, i, t.scale || 1);
        putReal(D, M.values, i, t.value);
        const base = M.names + i * 18;
        D[base] = 32; D[base + 1] = t.name.length;
        const raw = Buffer.alloc(32); raw.write(t.name, 'latin1');
        for (let k = 0; k < 16; k++) D[base + 2 + k] = raw[2 * k] | (raw[2 * k + 1] << 8);
    }
    return M;
}

const TAGS = [
    { index: 0, name: 'MSB1', key: 1, value: 1520.4, status: 1, id: 1, fc: 4, addr: 30112, type: 4, scale: 0.1 },
    { index: 1, name: 'MSB2', key: 1, value: 480.6, status: 1, id: 2, fc: 3, addr: 0, type: 5 },
    { index: 2, name: 'GAS', key: 200, value: 0, status: 2, id: 3, fc: 3, addr: 8, type: 6 },
    { index: 3, name: 'DOWN', key: 2, value: 5, status: 0, id: 9, fc: 3, addr: 0, type: 2 },
    { index: 1500, name: 'TOTAL', key: 1, value: 2001, status: 1, port: 3, fc: 1, id: 0, addr: 1 },
    { index: 1501, name: 'TOTAL', key: 2, value: 2.001, status: 1, port: 3, fc: 5, id: 0, addr: 1, scale: 0.001 },
    { index: 1502, name: 'RATIO', key: 902, value: 0, status: 2, port: 3, fc: 4, id: 0, addr: 3 }
];

test('standard map v3 for 1000 and 2000 tags', () => {
    const a = FP7.standardMap(2000);
    assert.deepEqual([a.actives, a.ports, a.idModbus, a.addrs, a.fcodes, a.types, a.swaps, a.keys, a.scales, a.values, a.status, a.names],
        [1000, 3000, 5000, 7000, 9000, 11000, 13000, 15000, 17000, 21000, 25000, 27000]);
    const b = FP7.mergeMap({ preset: 'v3', tagCount: 1000 });
    assert.deepEqual([b.values, b.status, b.names, b.version], [11000, 13000, 14000, 3]);
    assert.equal(FP7.mergeMap({}).values, 8000);                    // nodes made before 1.5.0: v2 map
    assert.equal(FP7.mergeMap({ values: 9000 }).values, 9000);
    assert.equal(FP7.formatFormula(5, 10, 20, Math.fround(0.001)), '=SUM(T10:T20)*0.001');
    assert.equal(FP7.formatFormula(2, 3, 7, 1), '=T3-T7');
    assert.equal(FP7.formatFormula(9, 5, 0, 2), '=T5*2');
});

test('v3 / V4: Modbus details, calculated tags, status 2', async () => {
    const plc = new MockPLC();
    loadV3(plc, 2000, TAGS);
    const port = await plc.listen();
    const client = new MewtocolClient({ host: '127.0.0.1', port, timeout: 2000, frameMode: 'extended' });
    try {
        const cfg = await FP7.readConfig(client, { map: { preset: 'v3', tagCount: 2000 }, details: true });
        assert.equal(cfg.tags.length, TAGS.length);
        const t0 = cfg.tags.find(t => t.index === 0);
        assert.deepEqual([t0.port, t0.slaveId, t0.fcode, t0.address, t0.type, t0.scale], [1, 1, 4, 30112, 'UInt32', 0.1]);
        assert.equal(cfg.tags.find(t => t.index === 2).type, 'Float2x100');
        const c = cfg.tags.find(t => t.index === 1501);
        assert.deepEqual([c.calc, c.op, c.opName, c.sourceA, c.sourceB, c.formula], [true, 5, 'SUM', 0, 1, '=SUM(T0:T1)*0.001']);
        assert.equal(c.slaveId, undefined);
        assert.match(FP7.configToCsv(cfg), /formula/);
        assert.match(FP7.configToCsv(cfg), /=T0\+T1/);

        FP7.resolveKeys(cfg, new FP7.KeyCatalog(), {});
        const values = await FP7.readValues(client, cfg, { decimals: 'auto' });
        const bad = values.find(v => v.tag.index === 2);
        assert.deepEqual([bad.status, bad.connect, bad.badData, bad.value], [2, true, true, null]);
        const p = FP7.buildPayload(values, {});
        assert.deepEqual(p.MSB1, { kWh: 1520.4, connect: true });
        assert.deepEqual(p.GAS, { G_Nm3: null, connect: true });         // answers, but invalid value
        assert.deepEqual(p.DOWN, { kW: null, connect: false });
        assert.deepEqual(p.TOTAL, { kWh: 2001, kW: 2.001, connect: true });
        assert.deepEqual(Object.values(p.RATIO), [null, true]);         // CALC divide by 0 -> status 2
        // 'keep' sends the last value stored in the PLC also for status 2
        const kept = await FP7.readValues(client, cfg, { decimals: 'auto', onDisconnect: 'keep' });
        assert.equal(kept.find(v => v.tag.index === 1).value, 480.6);
    } finally {
        await client.close();
        await plc.close();
    }
});

/* ------------------------------------------------------------------ node with the v3 preset */
const fs = require('fs');
const os = require('os');
const path = require('path');
const helper = require('node-red-node-test-helper');
helper.init(require.resolve('node-red'));
const fp7Node = require('../mewtocol/mewtocol-fp7.js');

test('mewtocol-fp7 node: preset v3 (2000 tags) with CALC tags and badData count', async () => {
    const plc = new MockPLC();
    loadV3(plc, 2000, TAGS);
    const port = await plc.listen();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp7v3-'));
    await new Promise(r => helper.startServer(r));
    helper.settings({ userDir: dir });
    try {
        await helper.load(fp7Node, [
            { id: 'n1', type: 'mewtocol-fp7', host: '127.0.0.1', port: String(port), timeout: '2000', station: 'EE', framemode: 'extended',
              format: 'device', decimals: 'auto', refresh: '600', readstatus: true, ondisconnect: 'null', mappreset: 'v3', map_tagCount: '2000',
              wires: [['out'], ['cfg'], ['err']] },
            { id: 'out', type: 'helper' }, { id: 'cfg', type: 'helper' }, { id: 'err', type: 'helper' }
        ]);
        const next = (id) => new Promise(r => helper.getNode(id).once('input', r));
        let p = next('out');
        helper.getNode('n1').receive({});
        const msg = await p;
        assert.deepEqual(msg.payload.TOTAL, { kWh: 2001, kW: 2.001, connect: true });
        assert.equal(msg.fp7.badData, 2);
        assert.equal(msg.fp7.calc, 3);
        assert.equal(msg.fp7.disconnected, 1);
        p = next('cfg');
        helper.getNode('n1').receive({ topic: 'config' });
        const cfg = await p;
        assert.equal(cfg.payload.map.values, 21000);
        assert.equal(cfg.payload.tags.find(t => t.index === 1500).formula, '=T0+T1');
    } finally {
        await helper.unload();
        await new Promise(r => helper.stopServer(r));
        await plc.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
