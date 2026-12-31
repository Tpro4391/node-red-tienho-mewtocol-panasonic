'use strict';
/**
 * Minimal FTP client (no dependencies) for the FP7 built-in FTP server (SD card):
 * login, list a folder, file size, download. Passive mode (PASV) by default, active mode (PORT) optional.
 */
const net = require('net');

class FtpError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'FtpError';
        this.code = code;
    }
}

class FtpClient {
    /**
     * @param {object} o host, port (21), user, password, timeout (ms), active (bool), pasvHost ('control' | 'server')
     */
    constructor(o) {
        this.o = Object.assign({ port: 21, user: 'anonymous', password: '', timeout: 10000, active: false, pasvHost: 'control' }, o || {});
        this.sock = null;
        this.buf = '';
        this.waiters = [];
        this.lines = [];
    }

    /* ---------------------------------------------------------------- control connection */
    _onData(chunk) {
        this.buf += chunk.toString('latin1');
        let i;
        while ((i = this.buf.indexOf('\n')) >= 0) {
            const line = this.buf.slice(0, i).replace(/\r$/, '');
            this.buf = this.buf.slice(i + 1);
            this.lines.push(line);
            this._tryReply();
        }
    }

    /** A complete reply: "123 text" or "123-text ... 123 text". */
    _tryReply() {
        if (!this.lines.length) return;
        const first = this.lines[0];
        const m = /^(\d{3})([ -])/.exec(first);
        if (!m) { this.lines.shift(); return this._tryReply(); }
        let end = 0;
        if (m[2] === '-') {
            end = this.lines.findIndex((l, k) => k > 0 && l.startsWith(m[1] + ' '));
            if (end < 0) return;
        }
        const text = this.lines.splice(0, end + 1).join('\n');
        const reply = { code: parseInt(m[1], 10), text };
        const w = this.waiters.shift();
        if (w) w.resolve(reply);
        else this.pending = reply; // unsolicited (e.g. banner before anyone waits)
        if (this.lines.length) this._tryReply();
    }

    _reply() {
        if (this.pending) { const r = this.pending; this.pending = null; return Promise.resolve(r); }
        return new Promise((resolve, reject) => {
            const w = { resolve: (r) => { clearTimeout(w.t); resolve(r); }, reject: (e) => { clearTimeout(w.t); reject(e); } };
            w.t = setTimeout(() => {
                const k = this.waiters.indexOf(w);
                if (k >= 0) this.waiters.splice(k, 1);
                reject(new FtpError('FTP timeout', 'ETIMEDOUT'));
                this.destroy();
            }, this.o.timeout);
            this.waiters.push(w);
        });
    }

    async cmd(line, okCodes) {
        if (!this.sock) throw new FtpError('FTP not connected', 'ENOTCONN');
        this.sock.write(line + '\r\n', 'latin1');
        const r = await this._reply();
        if (okCodes && !okCodes.some(c => (c < 10 ? Math.floor(r.code / 100) === c : r.code === c))) {
            const shown = /^PASS /.test(line) ? 'PASS ****' : line;
            throw new FtpError(shown + ' -> ' + r.text, 'E' + r.code);
        }
        return r;
    }

    async connect() {
        await new Promise((resolve, reject) => {
            const s = net.connect({ host: this.o.host, port: this.o.port });
            const t = setTimeout(() => { s.destroy(); reject(new FtpError('FTP connect timeout ' + this.o.host + ':' + this.o.port, 'ETIMEDOUT')); }, this.o.timeout);
            s.once('connect', () => { clearTimeout(t); resolve(); });
            s.once('error', (e) => { clearTimeout(t); reject(e); });
            this.sock = s;
        });
        this.sock.setNoDelay(true);
        this.sock.on('data', (d) => this._onData(d));
        this.sock.on('error', (e) => this._fail(e));
        this.sock.on('close', () => this._fail(new FtpError('FTP connection closed', 'ECONNRESET')));
        const hello = await this._reply();
        if (hello.code !== 220) throw new FtpError('FTP server: ' + hello.text, 'E' + hello.code);
        let r = await this.cmd('USER ' + this.o.user);
        if (r.code === 331 || r.code === 332) r = await this.cmd('PASS ' + this.o.password);
        if (r.code !== 230 && r.code !== 202) throw new FtpError('FTP login failed: ' + r.text, 'EAUTH');
        await this.cmd('TYPE I', [2]);
        return this;
    }

    _fail(e) {
        const ws = this.waiters.splice(0);
        for (const w of ws) w.reject(e);
        this.sock = null;
    }

    destroy() {
        if (this.sock) this.sock.destroy();
        this.sock = null;
    }

    async quit() {
        if (!this.sock) return;
        try { await this.cmd('QUIT'); } catch (e) { /* ignore */ }
        this.destroy();
    }

    /* ---------------------------------------------------------------- data connection */
    async _data(command) {
        let dataSock;
        let server = null;
        if (!this.o.active) {
            const r = await this.cmd('PASV', [227]);
            const m = /(\d+),(\d+),(\d+),(\d+),(\d+),(\d+)/.exec(r.text);
            if (!m) throw new FtpError('Bad PASV reply: ' + r.text, 'EPASV');
            const ip = m.slice(1, 5).join('.');
            const host = this.o.pasvHost === 'server' && ip !== '0.0.0.0' ? ip : this.o.host;
            const port = parseInt(m[5], 10) * 256 + parseInt(m[6], 10);
            dataSock = net.connect({ host, port });
        } else {
            server = net.createServer();
            await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, this.sock.localAddress.replace(/^::ffff:/, ''), resolve); });
            const ip = this.sock.localAddress.replace(/^::ffff:/, '').split('.');
            const p = server.address().port;
            await this.cmd('PORT ' + ip.join(',') + ',' + (p >> 8) + ',' + (p & 255), [2]);
        }
        const chunks = [];
        const received = new Promise((resolve, reject) => {
            const attach = (s) => {
                s.on('data', (d) => chunks.push(d));
                s.once('end', resolve);
                s.once('close', resolve);
                s.once('error', reject);
            };
            if (dataSock) attach(dataSock);
            else server.once('connection', (s) => { dataSock = s; attach(s); server.close(); });
        });
        received.catch(() => {});
        const timer = new Promise((resolve, reject) => {
            this._dataTimer = setTimeout(() => reject(new FtpError('FTP data timeout', 'ETIMEDOUT')), Math.max(this.o.timeout, 30000) * 4);
        });
        try {
            const r = await this.cmd(command);
            if (r.code !== 150 && r.code !== 125) throw new FtpError(command + ' -> ' + r.text, 'E' + r.code);
            await Promise.race([received, timer]);
            const done = await this._reply();
            if (Math.floor(done.code / 100) !== 2) throw new FtpError(command + ' -> ' + done.text, 'E' + done.code);
            return Buffer.concat(chunks);
        } finally {
            clearTimeout(this._dataTimer);
            if (dataSock) dataSock.destroy();
            if (server) server.close();
        }
    }

    /** File names of a folder (NLST, falls back to LIST). */
    async list(dir) {
        dir = dir || '';
        let text;
        try {
            text = (await this._data(dir ? 'NLST ' + dir : 'NLST')).toString('latin1');
        } catch (e) {
            if (!(e instanceof FtpError) || !/^E5/.test(e.code)) throw e;
            text = (await this._data(dir ? 'LIST ' + dir : 'LIST')).toString('latin1');
            return text.split(/\r?\n/).filter(l => l.trim() && !/^total /i.test(l))
                .map(l => l.trim().split(/\s+/).pop());
        }
        return text.split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(n => n.split('/').pop());
    }

    /** File size in bytes, or null when the server does not support SIZE. */
    async size(file) {
        try {
            const r = await this.cmd('SIZE ' + file);
            if (r.code !== 213) return null;
            return parseInt(r.text.slice(4), 10);
        } catch (e) {
            if (e instanceof FtpError && e.code === 'ETIMEDOUT') throw e;
            return null;
        }
    }

    async download(file) {
        return this._data('RETR ' + file);
    }
}

/** Is the FTP server answering? Connect, read the 220 banner, close (no login). */
function ping(host, port, timeout) {
    return new Promise((resolve) => {
        const s = net.connect({ host, port: port || 21 });
        let buf = '';
        const t = setTimeout(() => { s.destroy(); resolve(false); }, timeout || 5000);
        s.on('data', (d) => {
            buf += d.toString('latin1');
            if (/^220/m.test(buf)) { clearTimeout(t); s.end('QUIT\r\n'); s.destroy(); resolve(true); }
        });
        s.once('error', () => { clearTimeout(t); resolve(false); });
        s.once('close', () => { clearTimeout(t); resolve(/^220/m.test(buf)); });
    });
}

module.exports = { FtpClient, FtpError, ping };
