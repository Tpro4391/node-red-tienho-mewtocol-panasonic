'use strict';
// FP7 log sync: download the data logging CSV files from the FP7 FTP server (SD card) and send the
// records that were missed while the PLC could not be reached (mode "gap"), or every new record (mode "all").
const fs = require('fs');
const path = require('path');
const { FtpClient, ping } = require('../lib/ftp');
const L = require('../lib/fp7log');
const { parseKeyMap } = require('../lib/dll');

module.exports = function (RED) {
    function num(v, def, min) {
        const n = parseFloat(v);
        return Number.isFinite(n) && n >= (min === undefined ? 0 : min) ? n : def;
    }

    function LogSyncNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;
        const creds = node.credentials || {};
        node.host = String(config.host || '').trim();
        node.ftpPort = num(config.ftpport, 21, 1);
        node.user = creds.user || 'anonymous';
        node.password = creds.password || '';
        node.folders = String(config.folders || '/').split(/[,;\n]+/).map(s => s.trim()).filter(Boolean);
        node.filter = L.parseFilter(config.filter);
        node.mode = config.mode === 'all' ? 'all' : 'gap';
        node.interval = num(config.interval, 60, 0);               // s, 0 = only on input
        node.minGap = num(config.mingap, 120, 0) * 1000;            // ms
        node.overlap = num(config.overlap, 0, 0) * 60000;           // ms
        node.maxDays = num(config.maxdays, 31, 1);
        node.firstRun = config.firstrun === 'days' ? 'days' : 'now';
        node.firstDays = num(config.firstdays, 1, 0);
        node.offset = L.parseUtcOffset(config.utcoffset === undefined ? '+07:00' : config.utcoffset);
        node.output = config.output === 'batch' ? 'batch' : 'record';
        node.format = config.format || 'device';
        node.keyMap = parseKeyMap(config.keymap || '');
        node.timeout = num(config.timeout, 10000, 1000);
        node.active = config.ftpmode === 'active';
        node.running = null;
        node.cache = new Map();                                     // path -> { size, parsed }

        const userDir = (RED.settings && RED.settings.userDir) || process.cwd();
        node.stateFile = path.join(userDir, 'mewtocol-fp7-logsync',
            (node.host || 'fp7').replace(/[^\w.-]/g, '_') + '_' + node.id.replace(/[^\w.-]/g, '_') + '.json');

        let state = { cursor: null, lastOk: null, down: false, gaps: [] };
        try {
            if (fs.existsSync(node.stateFile)) state = Object.assign(state, JSON.parse(fs.readFileSync(node.stateFile, 'utf8')));
        } catch (e) {
            node.warn('State file ' + node.stateFile + ' not read: ' + e.message);
        }
        node.state = state;
        let lastSave = 0;
        function save(force) {
            if (!force && Date.now() - lastSave < 300000) return;
            lastSave = Date.now();
            try {
                fs.mkdirSync(path.dirname(node.stateFile), { recursive: true });
                fs.writeFileSync(node.stateFile, JSON.stringify(state, null, 2));
            } catch (e) {
                node.warn('Cannot save ' + node.stateFile + ': ' + e.message);
            }
        }

        const fmt = (ts) => (ts ? L.tsToLocal(ts, node.offset).slice(5, 16) : '-');
        function status(fill, shape, text) { node.status(fill ? { fill, shape, text } : {}); }
        function idle() {
            if (node.mode === 'gap') {
                if (state.down) return status('yellow', 'ring', 'PLC offline since ' + fmt(state.lastOk));
                if (state.gaps.length) return status('yellow', 'dot', state.gaps.length + ' gap(s) to fill');
                return status('green', 'dot', 'online' + (node.lastSync ? ' • last fill ' + node.lastSync : ''));
            }
            status('green', 'dot', 'synced to ' + fmt(state.cursor));
        }

        // Node-RED was stopped (or the flow redeployed) for longer than the minimum gap: treat it as an outage
        const now0 = Date.now();
        if (node.mode === 'gap' && state.lastOk && now0 - state.lastOk > node.minGap) state.down = true;
        if (node.mode === 'all' && !state.cursor) {
            state.cursor = node.firstRun === 'days' ? now0 - node.firstDays * 86400000 : now0;
            save(true);
        }

        /* ------------------------------------------------------------ FTP download + parse */
        async function fetchRecords(from, to) {
            const ftp = new FtpClient({
                host: node.host, port: node.ftpPort, user: node.user, password: node.password,
                timeout: node.timeout, active: node.active
            });
            const files = [];
            const t0 = Date.now();
            await ftp.connect();
            try {
                for (const folder of node.folders) {
                    const names = await ftp.list(folder);
                    for (const name of L.selectFiles(names, from, to, node.offset, node.filter)) {
                        const p = folder.replace(/\/+$/, '') + '/' + name;
                        const size = await ftp.size(p);
                        const hit = node.cache.get(p);
                        let parsed;
                        if (hit && size !== null && hit.size === size) parsed = hit.parsed;
                        else {
                            status('blue', 'ring', 'download ' + name);
                            parsed = L.parseLogCsv(await ftp.download(p), { utcOffset: node.offset });
                            node.cache.delete(p);
                            node.cache.set(p, { size, parsed });
                            while (node.cache.size > 12) node.cache.delete(node.cache.keys().next().value);
                        }
                        files.push(Object.assign({ name: p }, parsed));
                    }
                }
            } finally {
                await ftp.quit();
            }
            const records = L.mergeRecords(files, { from, to, keyMap: node.keyMap });
            return { records, files: files.map(f => f.name), ms: Date.now() - t0 };
        }

        async function emit(records, info, send) {
            if (!records.length) return;
            if (node.output === 'batch') {
                send([{
                    topic: 'fp7log', payload: L.batchPayload(records, { format: node.format }), backfill: true,
                    records: records.length, from: records[0].ts, to: records[records.length - 1].ts, fp7log: info
                }, null]);
                return;
            }
            for (let i = 0; i < records.length; i++) {
                const r = records[i];
                send([{
                    topic: 'fp7log', payload: L.recordPayload(r, { format: node.format }), timestamp: r.ts, time: r.time,
                    backfill: true, fp7log: Object.assign({ index: i, count: records.length }, info)
                }, null]);
                if (i % 200 === 199) await new Promise(res => setImmediate(res));   // keep Node-RED responsive
            }
        }

        /** Sync (from, to] and send the records. */
        async function syncRange(from, to, reason, send) {
            const lim = Date.now() - node.maxDays * 86400000;
            if (from < lim) from = lim;
            const res = await fetchRecords(from, to);
            const info = { host: node.host, reason, from, to, fromText: L.tsToLocal(from, node.offset), toText: Number.isFinite(to) ? L.tsToLocal(to, node.offset) : null };
            await emit(res.records, info, send);
            send([null, {
                topic: 'fp7log/sync', payload: Object.assign({}, info, { records: res.records.length, files: res.files, durationMs: res.ms })
            }]);
            return res.records;
        }

        /* ------------------------------------------------------------ periodic work */
        async function tick(send, reason) {
            if (node.running) return node.running;
            node.running = (async () => {
                if (node.mode === 'all') {
                    const recs = await syncRange(state.cursor, Infinity, reason || 'interval', send);
                    if (recs.length) state.cursor = recs[recs.length - 1].ts;
                    save(true);
                    return idle();
                }
                // mode gap: is the PLC reachable?
                const ok = await ping(node.host, node.ftpPort, Math.min(node.timeout, 5000));
                const now = Date.now();
                if (!ok) {
                    if (!state.down) { state.down = true; save(true); node.log('PLC ' + node.host + ' offline since ' + fmt(state.lastOk)); }
                    return idle();
                }
                if (state.down) {
                    state.down = false;
                    if (state.lastOk && now - state.lastOk >= node.minGap) state.gaps.push({ from: state.lastOk, to: now });
                    save(true);
                }
                state.lastOk = now;
                save(false);
                while (state.gaps.length) {
                    const g = state.gaps[0];
                    status('blue', 'ring', 'filling ' + fmt(g.from) + ' → ' + fmt(g.to));
                    const recs = await syncRange(g.from - node.overlap, g.to + node.overlap, reason || 'gap', send);
                    state.gaps.shift();
                    node.lastSync = recs.length + ' rec ' + new Date().toLocaleTimeString();
                    save(true);
                }
                idle();
            })().catch((e) => {
                status('red', 'ring', String(e.code || e.message).slice(0, 32));
                send([null, { topic: 'fp7log/error', payload: { host: node.host, error: e.message, code: e.code } }]);
                // gap mode: a failed fill stays in the list and is retried on the next tick
            }).finally(() => { node.running = null; });
            return node.running;
        }

        const sendOut = (msgs) => node.send(msgs);
        if (!node.host) status('red', 'ring', 'no IP address');
        else {
            idle();
            if (node.interval > 0) {
                node.timer = setInterval(() => tick(sendOut), node.interval * 1000);
                node.first = setTimeout(() => tick(sendOut, 'start'), 1500);
            }
        }

        node.on('input', async function (msg, send, done) {
            send = send || sendOut;
            done = done || function (err) { if (err) node.error(err, msg); };
            const topic = String(msg.topic || '').toLowerCase();
            try {
                const p = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
                const from = L.parseTime(msg.from !== undefined ? msg.from : p.from, node.offset);
                if (from !== null) {
                    // manual back-fill of a time range: does not change the sync state
                    const to = L.parseTime(msg.to !== undefined ? msg.to : p.to, node.offset);
                    await syncRange(from, to === null ? Infinity : to, 'manual', send);
                    idle();
                    return done();
                }
                if (topic === 'reset') {
                    state = node.state = { cursor: node.mode === 'all' ? Date.now() : null, lastOk: null, down: false, gaps: [] };
                    save(true);
                    idle();
                    return done();
                }
                if (topic === 'offline' || (msg.error && topic !== 'online')) {
                    // e.g. error output of the FP7 tags node, or an MQTT / link status
                    if (node.mode === 'gap' && !state.down) { state.down = true; save(true); idle(); }
                    return done();
                }
                await tick(send, topic === 'online' ? 'online' : 'input');
                done();
            } catch (e) {
                status('red', 'ring', String(e.code || e.message).slice(0, 32));
                done(e);
            }
        });

        node.on('close', function (removed, done) {
            clearInterval(node.timer);
            clearTimeout(node.first);
            if (removed) {
                try { fs.unlinkSync(node.stateFile); } catch (e) { /* ignore */ }
                return done();
            }
            save(true);
            done();
        });
    }

    RED.nodes.registerType('mewtocol-fp7-logsync', LogSyncNode, {
        credentials: { user: { type: 'text' }, password: { type: 'password' } }
    });

    // editor helper: list the log files of a folder
    RED.httpAdmin.post('/mewtocol-fp7-logsync/list', RED.auth.needsPermission('mewtocol-fp7-logsync.read'), function (req, res) {
        const b = req.body || {};
        const host = String(b.host || '').trim();
        if (!/^[A-Za-z0-9.\-:_]+$/.test(host)) return res.status(400).json({ error: 'invalid host' });
        let password = b.password;
        if ((password === undefined || password === '__PWRD__') && b.id) {
            const c = RED.nodes.getCredentials(b.id);
            password = c ? c.password : '';
        }
        const ftp = new FtpClient({ host, port: num(b.port, 21, 1), user: b.user || 'anonymous', password: password || '', timeout: 8000, active: b.ftpmode === 'active' });
        const folder = String(b.folder || '/').split(/[,;\n]+/)[0].trim() || '/';
        (async () => {
            try {
                await ftp.connect();
                const names = await ftp.list(folder);
                const filter = L.parseFilter(b.filter);
                const csv = L.selectFiles(names, null, null, 420, filter);
                res.json({ folder, files: names.length, csv: csv.length, last: csv.slice(-5) });
            } catch (e) {
                res.status(500).json({ error: e.message });
            } finally {
                ftp.quit();
            }
        })();
    });
};
