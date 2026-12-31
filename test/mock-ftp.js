'use strict';
// Tiny FTP server for tests (passive + active mode, NLST / LIST / SIZE / RETR), files in memory.
const net = require('net');

class MockFTP {
    constructor(opts) {
        this.opts = Object.assign({ user: 'admin', password: 'Amitech@123', nlst: true }, opts || {});
        this.files = {};          // "/LOG1/a.csv" -> string | Buffer
        this.log = [];
        this.sessions = 0;
        this.handles = new Set();
    }

    listen() {
        this.server = net.createServer((s) => this._session(s));
        return new Promise(r => this.server.listen(0, '127.0.0.1', () => { this.port = this.server.address().port; r(this.port); }));
    }

    close() {
        if (!this.server) return Promise.resolve();
        for (const h of this.handles) { try { h.close ? h.close() : null; h.destroy ? h.destroy() : null; } catch (e) { /* ignore */ } }
        return new Promise(r => this.server.close(() => r()));
    }

    _session(s) {
        this.sessions++;
        this.handles.add(s);
        s.on('close', () => this.handles.delete(s));
        let user = null, logged = false, pasv = null, active = null, buf = '';
        const reply = (t) => s.write(t + '\r\n');
        const withData = (fn) => {
            if (pasv) {
                const srv = pasv; pasv = null;
                const go = (d) => { reply('150 Opening data connection'); fn(d); d.end(); srv.close(); setTimeout(() => reply('226 Transfer complete'), 5); };
                if (srv.client) go(srv.client); else srv.once('connection', go);
            } else if (active) {
                const d = net.connect(active); active = null;
                d.once('connect', () => { reply('150 Opening data connection'); fn(d); d.end(); setTimeout(() => reply('226 Transfer complete'), 5); });
            } else reply('425 Use PASV first');
        };
        const names = (dir) => Object.keys(this.files).filter(f => f.slice(0, f.lastIndexOf('/')) === dir.replace(/\/+$/, '')).map(f => f.split('/').pop());
        s.on('data', (d) => {
            buf += d.toString('latin1');
            let i;
            while ((i = buf.indexOf('\r\n')) >= 0) {
                const line = buf.slice(0, i); buf = buf.slice(i + 2);
                const sp = line.indexOf(' ');
                const c = (sp < 0 ? line : line.slice(0, sp)).toUpperCase();
                const arg = sp < 0 ? '' : line.slice(sp + 1);
                this.log.push(c === 'PASS' ? 'PASS ****' : line);
                if (c === 'USER') { user = arg; reply('331 Password required'); continue; }
                if (c === 'PASS') { logged = user === this.opts.user && arg === this.opts.password; reply(logged ? '230 Logged in' : '530 Login incorrect'); continue; }
                if (c === 'QUIT') { reply('221 Bye'); s.end(); continue; }
                if (!logged) { reply('530 Not logged in'); continue; }
                if (c === 'TYPE') reply('200 Type set');
                else if (c === 'PASV') {
                    if (pasv) pasv.close();
                    const srv = net.createServer((cl) => { srv.client = cl; this.handles.add(cl); });
                    this.handles.add(srv);
                    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; pasv = srv; reply('227 Entering Passive Mode (0,0,0,0,' + (p >> 8) + ',' + (p & 255) + ')'); });
                } else if (c === 'PORT') {
                    const n = arg.split(',').map(Number);
                    active = { host: n.slice(0, 4).join('.'), port: n[4] * 256 + n[5] };
                    reply('200 PORT ok');
                } else if (c === 'NLST') {
                    if (!this.opts.nlst) { if (pasv) { if (pasv.client) pasv.client.destroy(); pasv.close(); pasv = null; } reply('502 Not implemented'); }
                    else withData(d => d.write(names(arg || '/').join('\r\n') + '\r\n'));
                } else if (c === 'LIST') withData(d => d.write(names(arg || '/').map(n => '-rw-r--r-- 1 plc plc ' + Buffer.byteLength(this.files[(arg || '') + '/' + n]) + ' Dec 18 00:15 ' + n).join('\r\n') + '\r\n'));
                else if (c === 'SIZE') this.files[arg] !== undefined ? reply('213 ' + Buffer.byteLength(this.files[arg])) : reply('550 No such file');
                else if (c === 'RETR') this.files[arg] !== undefined ? withData(d => d.write(this.files[arg])) : reply('550 No such file');
                else reply('502 Not implemented');
            }
        });
        s.on('error', () => {});
        reply('220 FP7 FTP server ready');
    }
}

module.exports = MockFTP;
