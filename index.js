const http = require('http');
const crypto = require('crypto');
const { handleSyncRequest } = require('./syncMiddleware');
const { startCloudflareTunnel, stopCloudflareTunnel } = require('./cloudflareTunnel.js');
const { spawn } = require('child_process');
const path = require('path');
const { WebSocketServer } = require('ws');
const fs = require('fs');

let pty = null;
try {
    pty = require('node-pty');
} catch (err) {
    console.log('node-pty unavailable in this environment, falling back to child_process.spawn.');
}

require('dotenv').config({ quiet: true });
const PORT = process.env.PORT || 14484;
const PASSWORD = process.env.PASSWORD || 'mysecret.#';
const cfToken = process.env.CF_TOKEN || '';

const ZERO_CHUNK = Buffer.alloc(64 * 1024); // Buffer.alloc 默认全填充为 0
const MAX_HTTP_SESSIONS = 10;
const HTTP_SESSION_IDLE_MS = 10 * 60 * 1000; // 10 分钟无活动自动回收
const HTTP_CLOSED_GRACE_MS = 30 * 1000;      // 退出后保留 30 秒，确保前端拉走最后输出
const MAX_OUTPUT_BUFFER = 512 * 1024;        // 单会话最大输出缓冲 512 KB
const MAX_FAILED_AUTH = 5;                   // 单会话最多连续输错 5 次密码

// 1. 创建 HTTP 服务，托管基于 xterm.js 的网页终端界面
const htmlTemplate = fs.readFileSync(path.join(__dirname, 'www/index.html'), 'utf8');

function renderHtml() {
    const now = new Date();
    // 格式化为 "YYYY-MM-DD HH:mm:ss UTC"
    const formattedTime = now.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
    return htmlTemplate
        .replace('{{now.Format "2006-01-02 15:04:05 UTC"}}', formattedTime)
        .replace('{{now.UnixMilli}}', String(now.getTime()));
}

const TERM_HTML = `<!DOCTYPE html>
<html>
<head>
    <title>Container Terminal</title>
    <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/xterm@5.3.0/css/xterm.css" />
    <script src="https://cdn.jsdelivr.net/npm/xterm@5.3.0/lib/xterm.js"></script>
    <script src="https://cdn.jsdelivr.net/npm/xterm-addon-fit@0.8.0/lib/xterm-addon-fit.js"></script>
    <style>
        body, html { margin: 0; padding: 0; width: 100%; height: 100%; background: #000; overflow: hidden; }
        #terminal { width: 100vw; height: 100vh; }
    </style>
</head>
<body>
    <div id="terminal"></div>
    <script>
        const term = new Terminal({ cursorBlink: true, fontSize: 14 });
        const fitAddon = new FitAddon.FitAddon();
        term.loadAddon(fitAddon);
        term.open(document.getElementById('terminal'));
        fitAddon.fit();

        const modeParam = new URLSearchParams(location.search).get('mode') || 'auto';
        let activeMode = null; // 'ws' | 'http'
        let ws = null;
        let wsHeartbeat = null;
        let wsOpened = false;
        let wsFallbackTimer = null;
        let httpFallbackStarted = false;

        let httpSid = '';
        let httpClosed = false;
        let pollTimer = null;
        let pollInFlight = false;
        let pollAgain = false;
        let pollErrors = 0;
        let lastSentCols = 0;
        let lastSentRows = 0;

        let inputBuffer = '';
        let inputSending = false;
        let inputErrors = 0;

        function clearWsHeartbeat() {
            if (wsHeartbeat) {
                clearInterval(wsHeartbeat);
                wsHeartbeat = null;
            }
        }

        function sendResize() {
            fitAddon.fit();
            if (term.cols <= 0 || term.rows <= 0) return;

            if (activeMode === 'ws' && ws && ws.readyState === 1) {
                ws.send('\\x01' + JSON.stringify({ cols: term.cols, rows: term.rows }));
                return;
            }
            if (activeMode === 'http' && httpSid && !httpClosed) {
                if (term.cols === lastSentCols && term.rows === lastSentRows) return;
                lastSentCols = term.cols;
                lastSentRows = term.rows;
                fetch('/term/resize', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'x-term-sid': httpSid
                    },
                    body: JSON.stringify({ cols: term.cols, rows: term.rows })
                }).catch(() => {});
            }
        }

        function schedulePoll(delayMs) {
            if (httpClosed) return;
            if (pollTimer) clearTimeout(pollTimer);
            pollTimer = setTimeout(pollOnce, delayMs);
        }

        function triggerImmediatePoll() {
            if (httpClosed || !httpSid) return;
            if (pollInFlight) {
                pollAgain = true;
            } else {
                schedulePoll(0);
            }
        }

        async function pollOnce() {
            if (httpClosed || !httpSid || pollInFlight) return;
            pollInFlight = true;
            pollAgain = false;
            let nextDelay = document.hidden ? 800 : 250;

            try {
                const resp = await fetch('/term/poll', {
                    method: 'GET',
                    headers: { 'x-term-sid': httpSid },
                    cache: 'no-store'
                });
                if (resp.status >= 400 && resp.status < 500) {
                    httpClosed = true;
                    term.writeln('\\r\\n[HTTP session expired or closed (' + resp.status + '). Refresh the page to reconnect.]');
                    return;
                }
                if (!resp.ok) {
                    throw new Error('HTTP ' + resp.status);
                }
                const payload = await resp.json();
                pollErrors = 0;

                if (payload.data) {
                    term.write(payload.data);
                    nextDelay = 60;
                }
                if (payload.closed) {
                    httpClosed = true;
                    term.writeln('\\r\\n[Session closed.]');
                    return;
                }
            } catch (err) {
                pollErrors++;
                if (pollErrors >= 15) {
                    httpClosed = true;
                    term.writeln('\\r\\n[HTTP connection lost. Refresh the page to reconnect.]');
                    return;
                }
                nextDelay = Math.min(2000, 300 * pollErrors);
            } finally {
                pollInFlight = false;
                if (!httpClosed) {
                    schedulePoll(pollAgain ? 0 : nextDelay);
                }
            }
        }

        async function flushHttpInput() {
            if (inputSending || httpClosed || !httpSid || !inputBuffer) return;
            inputSending = true;
            const chunk = inputBuffer;
            inputBuffer = '';
            let retryDelay = 10;

            try {
                const resp = await fetch('/term/input', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'x-term-sid': httpSid
                    },
                    body: JSON.stringify({ data: chunk })
                });
                if (resp.status === 404) {
                    httpClosed = true;
                    term.writeln('\\r\\n[HTTP session expired or closed. Refresh the page to reconnect.]');
                    return;
                }
                if (resp.status >= 400 && resp.status < 500) {
                    inputErrors = 0;
                    term.writeln('\\r\\n[Input rejected: HTTP ' + resp.status + ']');
                    return;
                }
                if (!resp.ok) {
                    throw new Error('HTTP ' + resp.status);
                }
                inputErrors = 0;
                triggerImmediatePoll();
            } catch {
                inputErrors++;
                if (inputErrors <= 8) {
                    inputBuffer = chunk + inputBuffer;
                    retryDelay = Math.min(2000, 150 * inputErrors);
                } else {
                    inputErrors = 0;
                    term.writeln('\\r\\n[Failed to send input after retries.]');
                }
            } finally {
                inputSending = false;
                if (inputBuffer && !httpClosed) {
                    setTimeout(flushHttpInput, retryDelay);
                }
            }
        }

        function closeHttpSession() {
            if (!httpSid || httpClosed) return;
            httpClosed = true;
            if (pollTimer) clearTimeout(pollTimer);
            const payload = JSON.stringify({ sid: httpSid });
            if (navigator.sendBeacon) {
                navigator.sendBeacon('/term/close', new Blob([payload], { type: 'application/json' }));
            } else {
                fetch('/term/close', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: payload,
                    keepalive: true
                }).catch(() => {});
            }
        }

        async function startHttpMode(reason) {
            if (httpFallbackStarted) return;
            httpFallbackStarted = true;
            if (wsFallbackTimer) {
                clearTimeout(wsFallbackTimer);
                wsFallbackTimer = null;
            }
            if (ws) {
                try { ws.close(); } catch {}
                ws = null;
            }
            clearWsHeartbeat();

            if (reason) {
                term.writeln('[' + reason + ']');
            }

            fitAddon.fit();
            lastSentCols = term.cols;
            lastSentRows = term.rows;
            try {
                const resp = await fetch('/term/session', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ cols: term.cols, rows: term.rows })
                });
                const payload = await resp.json().catch(() => ({}));
                if (!resp.ok || !payload.sid) {
                    term.writeln('[Failed to start HTTP terminal session: ' + (payload.error || ('HTTP ' + resp.status)) + ']');
                    return;
                }
                httpSid = payload.sid;
                activeMode = 'http';
                httpClosed = false;
                window.addEventListener('pagehide', closeHttpSession);
                document.addEventListener('visibilitychange', () => {
                    if (!document.hidden && !httpClosed) schedulePoll(0);
                });
                schedulePoll(0);
                if (inputBuffer) flushHttpInput();
            } catch (err) {
                term.writeln('[HTTP terminal init error: ' + err.message + ']');
            }
        }

        function startWsMode(allowFallback) {
            const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
            ws = new WebSocket(protocol + '//' + location.host + '/term');

            if (allowFallback) {
                wsFallbackTimer = setTimeout(() => {
                    if (!wsOpened) {
                        startHttpMode('WebSocket timed out, switching to HTTP mode');
                    }
                }, 2500);
            }

            ws.onopen = () => {
                wsOpened = true;
                activeMode = 'ws';
                if (wsFallbackTimer) {
                    clearTimeout(wsFallbackTimer);
                    wsFallbackTimer = null;
                }
                sendResize();
                wsHeartbeat = setInterval(() => {
                    if (ws && ws.readyState === 1) {
                        ws.send('\\x00');
                    } else {
                        clearWsHeartbeat();
                    }
                }, 20000);
            };

            ws.onmessage = (event) => {
                term.write(event.data);
            };

            ws.onerror = () => {
                if (allowFallback && !wsOpened) {
                    startHttpMode('WebSocket unavailable, switching to HTTP mode');
                } else if (!allowFallback && !wsOpened) {
                    term.writeln('\\r\\n[WebSocket error. Try /term?mode=http]');
                }
            };

            ws.onclose = (event) => {
                clearWsHeartbeat();
                if (allowFallback && !wsOpened) {
                    startHttpMode('WebSocket unavailable, switching to HTTP mode');
                } else if (wsOpened) {
                    term.writeln('\\r\\n[WS closed: code=' + event.code + ']');
                }
            };
        }

        term.onData((data) => {
            if (activeMode === 'ws' && ws && ws.readyState === 1) {
                ws.send(data);
                return;
            }
            if (activeMode === 'http' && !httpClosed) {
                inputBuffer += data;
                flushHttpInput();
            }
        });

        let resizeTimer;
        window.addEventListener('resize', () => {
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(sendResize, 120);
        });

        if (modeParam === 'http') {
            startHttpMode('HTTP polling mode');
        } else if (modeParam === 'ws') {
            startWsMode(false);
        } else {
            startWsMode(true);
        }
    </script>
</body>
</html>`;

function verifyPassword(input) {
    const a = crypto.createHash('sha256').update(String(input), 'utf8').digest();
    const b = crypto.createHash('sha256').update(String(PASSWORD), 'utf8').digest();
    return crypto.timingSafeEqual(a, b);
}

function clampInt(val, min, max, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(n)));
}

function sendJson(res, statusCode, payload) {
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0'
    });
    res.end(JSON.stringify(payload));
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        let aborted = false;

        req.on('data', (chunk) => {
            if (aborted) return;
            size += chunk.length;
            if (size > maxBytes) {
                aborted = true;
                req.pause();
                const err = new Error('Payload too large');
                err.statusCode = 413;
                reject(err);
                return;
            }
            chunks.push(chunk);
        });

        req.on('end', () => {
            if (aborted) return;
            const raw = Buffer.concat(chunks).toString('utf8');
            if (!raw.trim()) return resolve({});
            try {
                resolve(JSON.parse(raw));
            } catch {
                const err = new Error('Invalid JSON');
                err.statusCode = 400;
                reject(err);
            }
        });

        req.on('error', (err) => {
            if (!aborted) reject(err);
        });
    });
}

function getSessionId(req, urlObj, body) {
    const headerSid = req.headers['x-term-sid'];
    if (typeof headerSid === 'string' && headerSid.trim()) return headerSid.trim();
    if (body && typeof body.sid === 'string' && body.sid.trim()) return body.sid.trim();
    const querySid = urlObj.searchParams.get('sid');
    if (querySid && querySid.trim()) return querySid.trim();
    return '';
}

function tokenizeInput(str) {
    const tokens = [];
    let i = 0;
    while (i < str.length) {
        if (str[i] === '\x1b') {
            if (str[i + 1] === '[') {
                let j = i + 2;
                while (j < str.length && str.charCodeAt(j) >= 0x20 && str.charCodeAt(j) <= 0x3f) {
                    j++;
                }
                if (j < str.length) j++;
                tokens.push(str.slice(i, j));
                i = j;
                continue;
            }
            if (str[i + 1] === 'O' && i + 2 < str.length) {
                tokens.push(str.slice(i, i + 3));
                i += 3;
                continue;
            }
            tokens.push(str[i]);
            i++;
            continue;
        }
        if (str[i] === '\r' && str[i + 1] === '\n') {
            tokens.push('\r');
            i += 2;
            continue;
        }
        tokens.push(str[i]);
        i++;
    }
    return tokens;
}

// 统一的终端会话核心，同时供 WebSocket 和 HTTP 短轮询复用
function createTerminalSession(send, onClose, initialCols = 80, initialRows = 30) {
    let authenticated = false;
    let passBuffer = '';
    let failedAuth = 0;
    let shell = null;
    let usingPty = false;
    let closed = false;
    let termCols = clampInt(initialCols, 20, 500, 80);
    let termRows = clampInt(initialRows, 5, 200, 30);

    // 仅在无 pty（普通管道模式）下使用的状态
    let cmdBuffer = '';
    let currentCwd = __dirname;
    const cmdHistory = [];
    let historyIndex = 0;

    function replaceLine(newCmd) {
        if (cmdBuffer.length > 0) {
            send('\b \b'.repeat(cmdBuffer.length));
        }
        cmdBuffer = newCmd;
        if (newCmd) send(newCmd);
    }

    function destroy() {
        if (closed) return;
        closed = true;
        if (shell) {
            const proc = shell;
            shell = null;
            try {
                if (!usingPty && proc.pid > 0) process.kill(-proc.pid, 'SIGKILL');
                else proc.kill();
            } catch {
                try { proc.kill(); } catch {}
            }
        }
        if (onClose) onClose();
    }

    function handleTabComplete() {
        const lastSpace = cmdBuffer.lastIndexOf(' ');
        const token = lastSpace === -1 ? cmdBuffer : cmdBuffer.slice(lastSpace + 1);
        const lastSlash = token.lastIndexOf('/');
        const dirPart = lastSlash === -1 ? '' : token.slice(0, lastSlash + 1);
        const basePart = lastSlash === -1 ? token : token.slice(lastSlash + 1);

        const searchDir = path.resolve(currentCwd, dirPart || '.');
        let entries = [];
        try {
            entries = fs.readdirSync(searchDir).filter((name) => name.startsWith(basePart));
        } catch {
            return;
        }
        if (entries.length === 0) return;

        if (entries.length === 1) {
            let match = entries[0];
            try {
                if (fs.statSync(path.join(searchDir, match)).isDirectory()) match += '/';
            } catch {}
            const append = match.slice(basePart.length);
            cmdBuffer += append;
            send(append);
        } else {
            let prefix = entries[0];
            for (const item of entries.slice(1)) {
                while (!item.startsWith(prefix)) prefix = prefix.slice(0, -1);
            }
            const append = prefix.slice(basePart.length);
            if (append) {
                cmdBuffer += append;
                send(append);
            } else {
                send('\r\n' + entries.join('  ') + '\r\n$ ' + cmdBuffer);
            }
        }
    }

    function spawnShell() {
        const shellBin = fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';

        if (pty) {
            try {
                shell = pty.spawn(shellBin, ['-l'], {
                    name: 'xterm-256color',
                    cols: termCols,
                    rows: termRows,
                    cwd: __dirname,
                    env: { ...process.env, TERM: 'xterm-256color', SHELL: shellBin }
                });
                usingPty = true;

                shell.onData((data) => {
                    if (!closed) send(data);
                });
                shell.on('exit', () => {
                    destroy();
                });
                return;
            } catch (err) {
                console.log('node-pty spawn failed, falling back to child_process.spawn:', err.message);
                shell = null;
                usingPty = false;
            }
        }

        try {
            shell = spawn(shellBin, ['-i'], {
                cwd: __dirname,
                env: process.env,
                stdio: ['pipe', 'pipe', 'pipe'],
                detached: true
            });
            usingPty = false;

            const sendOut = (data) => {
                if (!closed) {
                    send(data.toString().replace(/\r?\n/g, '\r\n'));
                }
            };

            shell.stdout.on('data', sendOut);
            shell.stderr.on('data', sendOut);
            shell.on('error', (err) => {
                if (!closed) {
                    send(`\r\n[Spawn failed: ${err.message}]\r\n`);
                    destroy();
                }
            });
            shell.on('exit', () => {
                destroy();
            });
        } catch (err) {
            send(`\r\n[Terminal unavailable: ${err.message}]\r\n`);
            destroy();
        }
    }

    function resize(cols, rows) {
        if (closed) return;
        termCols = clampInt(cols, 20, 500, termCols);
        termRows = clampInt(rows, 5, 200, termRows);
        if (usingPty && shell) {
            try {
                shell.resize(termCols, termRows);
            } catch {}
        }
    }

    function handleInput(rawInput) {
        if (closed || !rawInput) return;
        const tokens = tokenizeInput(rawInput);

        for (let i = 0; i < tokens.length; i++) {
            if (closed) return;
            const tok = tokens[i];

            if (!authenticated) {
                if (tok === '\r' || tok === '\n') {
                    if (verifyPassword(passBuffer)) {
                        authenticated = true;
                        passBuffer = '';
                        failedAuth = 0;
                        send('\r\nAccess Granted. Welcome to the container shell!\r\n\r\n');
                        spawnShell();
                    } else {
                        failedAuth++;
                        passBuffer = '';
                        if (failedAuth >= MAX_FAILED_AUTH) {
                            send('\r\nAccess denied. Too many failed attempts.\r\n');
                            destroy();
                            return;
                        }
                        send('\r\nAccess denied.\r\nPassword:');
                    }
                } else if (tok === '\b' || tok === '\x7f') {
                    if (passBuffer.length > 0) {
                        passBuffer = Array.from(passBuffer).slice(0, -1).join('');
                        send('\b \b');
                    }
                } else if (!tok.startsWith('\x1b') && tok.charCodeAt(0) >= 0x20) {
                    passBuffer += tok;
                    send('*');
                }
                continue;
            }

            if (!shell) return;

            if (usingPty) {
                const rest = tokens.slice(i).join('').replace(/\x08/g, '\x7f');
                shell.write(rest);
                return;
            }

            if (!shell.stdin || shell.stdin.destroyed) return;

            // ===== 无 PTY 模式：Node.js 端行缓冲 =====
            if (tok === '\r' || tok === '\n') {
                send('\r\n');
                const trimmed = cmdBuffer.trim();

                if (trimmed === 'clear') {
                    send('\x1b[2J\x1b[H');
                    cmdBuffer = '';
                    shell.stdin.write('\n');
                    continue;
                }
                if (trimmed && cmdHistory[cmdHistory.length - 1] !== trimmed) {
                    cmdHistory.push(trimmed);
                    if (cmdHistory.length > 50) cmdHistory.shift();
                }
                historyIndex = cmdHistory.length;

                if (trimmed === 'cd') {
                    currentCwd = process.env.HOME || __dirname;
                } else if (trimmed.startsWith('cd ')) {
                    const target = trimmed.slice(3).trim().replace(/^['"]|['"]$/g, '');
                    const nextDir = path.resolve(currentCwd, target);
                    try {
                        if (fs.statSync(nextDir).isDirectory()) currentCwd = nextDir;
                    } catch {}
                }

                shell.stdin.write(cmdBuffer + '\n');
                cmdBuffer = '';
            } else if (tok === '\x7f' || tok === '\b') {
                if (cmdBuffer.length > 0) {
                    cmdBuffer = cmdBuffer.slice(0, -1);
                    send('\b \b');
                }
            } else if (tok === '\t') {
                handleTabComplete();
            } else if (tok === '\x03') {
                cmdBuffer = '';
                send('^C\r\n');
                historyIndex = cmdHistory.length;
                try {
                    if (shell.pid > 0) process.kill(-shell.pid, 'SIGINT');
                    else shell.kill('SIGINT');
                } catch {
                    try { shell.kill('SIGINT'); } catch {}
                }
            } else if (tok === '\x1b[A') {
                if (historyIndex > 0) {
                    historyIndex--;
                    replaceLine(cmdHistory[historyIndex]);
                }
            } else if (tok === '\x1b[B') {
                if (historyIndex < cmdHistory.length - 1) {
                    historyIndex++;
                    replaceLine(cmdHistory[historyIndex]);
                } else if (historyIndex === cmdHistory.length - 1) {
                    historyIndex = cmdHistory.length;
                    replaceLine('');
                }
            } else if (!tok.startsWith('\x1b')) {
                cmdBuffer += tok;
                send(tok);
            }
        }
    }

    send('Password:');

    return { handleInput, resize, destroy };
}

const httpSessions = new Map();

const sessionGcInterval = setInterval(() => {
    const now = Date.now();
    for (const [sid, s] of httpSessions.entries()) {
        if (s.closed) {
            if (now - s.closedAt > HTTP_CLOSED_GRACE_MS) {
                httpSessions.delete(sid);
            }
        } else if (now - s.lastActive > HTTP_SESSION_IDLE_MS) {
            s.terminal.destroy();
            httpSessions.delete(sid);
        }
    }
}, 30000);
sessionGcInterval.unref();

const server = http.createServer(async (req, res) => {
    if (handleSyncRequest(req, res)) return;

    const urlObj = new URL(req.url, 'http://localhost');
    const pathname = urlObj.pathname;

    // 专门给 UptimeRobot 用的防缓存监控接口
    if (pathname === '/ping') {
        res.writeHead(200, {
            'Content-Type': 'text/plain',
            'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
            'Pragma': 'no-cache',
            'Expires': '0'
        });
        res.end('active:' + Date.now());
        return;
    }

    if (pathname === '/' || pathname === '/index.html') {
        res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store, no-cache, must-revalidate'
        });
        res.end(renderHtml());
        return;
    }

    if (pathname === '/100mb.bin') {
        const totalBytes = 100 * 1024 * 1024; // 100MB
        let sentBytes = 0;
        res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': totalBytes,
            'Content-Disposition': 'attachment; filename="100mb.bin"',
            'Cache-Control': 'no-store, no-cache, must-revalidate',
            'Pragma': 'no-cache'
        });

        if (req.method === 'HEAD') {
            res.end();
            return;
        }

        function writeChunk() {
            let ok = true;
            while (sentBytes < totalBytes && ok) {
                const remaining = totalBytes - sentBytes;
                const chunk = remaining >= ZERO_CHUNK.length
                    ? ZERO_CHUNK
                    : ZERO_CHUNK.subarray(0, remaining);
                sentBytes += chunk.length;
                ok = res.write(chunk);
            }
            if (sentBytes < totalBytes) {
                res.once('drain', writeChunk);
            } else {
                res.end();
            }
        }

        res.on('close', () => {
            sentBytes = totalBytes;
        });

        writeChunk();
        return;
    }

    if (pathname.startsWith('/api/v1/login')) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
            status: 'error',
            message: 'Security alert: Error username or password, or access denied from unauthorized IP location.'
        }));
        return;
    }

    if (pathname === '/term' || pathname === '/term/') {
        res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store, no-cache, must-revalidate'
        });
        res.end(TERM_HTML);
        return;
    }

    // ===== 纯 HTTP 短轮询终端接口 =====
    if (pathname === '/term/session') {
        if (req.method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed' });
            return;
        }
        try {
            let activeCount = 0;
            for (const s of httpSessions.values()) {
                if (!s.closed) activeCount++;
            }
            if (activeCount >= MAX_HTTP_SESSIONS) {
                sendJson(res, 429, { error: 'Too many active terminal sessions' });
                return;
            }
            const body = await readJsonBody(req, 64 * 1024);
            const sid = crypto.randomBytes(24).toString('hex');
            const session = {
                output: '',
                closed: false,
                closedAt: 0,
                lastActive: Date.now(),
                terminal: null
            };
            session.terminal = createTerminalSession(
                (chunk) => {
                    session.output += chunk;
                    if (session.output.length > MAX_OUTPUT_BUFFER) {
                        session.output = session.output.slice(session.output.length - MAX_OUTPUT_BUFFER);
                    }
                },
                () => {
                    if (!session.closed) {
                        session.closed = true;
                        session.closedAt = Date.now();
                    }
                },
                body.cols,
                body.rows
            );
            httpSessions.set(sid, session);
            sendJson(res, 200, { sid, mode: 'http' });
        } catch (err) {
            const code = err.statusCode || 500;
            sendJson(res, code, { error: err.message || 'Bad request' });
            if (code === 413) req.destroy();
        }
        return;
    }

    if (pathname === '/term/poll') {
        if (req.method !== 'GET') {
            sendJson(res, 405, { error: 'Method not allowed' });
            return;
        }
        const sid = getSessionId(req, urlObj, null);
        const session = httpSessions.get(sid);
        if (!session) {
            sendJson(res, 404, { error: 'Session not found', closed: true });
            return;
        }
        const data = session.output;
        session.output = '';
        session.lastActive = Date.now();
        const closed = session.closed;
        if (closed) {
            httpSessions.delete(sid);
        }
        sendJson(res, 200, { data, closed });
        return;
    }

    if (pathname === '/term/input') {
        if (req.method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed' });
            return;
        }
        try {
            const body = await readJsonBody(req, 1024 * 1024);
            const sid = getSessionId(req, urlObj, body);
            const session = httpSessions.get(sid);
            if (!session || session.closed) {
                sendJson(res, 404, { error: 'Session not found', closed: true });
                return;
            }
            session.lastActive = Date.now();
            if (typeof body.data === 'string' && body.data.length > 0) {
                session.terminal.handleInput(body.data);
            }
            sendJson(res, 200, { ok: true, closed: session.closed });
        } catch (err) {
            const code = err.statusCode || 500;
            sendJson(res, code, { error: err.message || 'Bad request' });
            if (code === 413) req.destroy();
        }
        return;
    }

    if (pathname === '/term/resize') {
        if (req.method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed' });
            return;
        }
        try {
            const body = await readJsonBody(req, 64 * 1024);
            const sid = getSessionId(req, urlObj, body);
            const session = httpSessions.get(sid);
            if (!session || session.closed) {
                sendJson(res, 404, { error: 'Session not found', closed: true });
                return;
            }
            session.lastActive = Date.now();
            session.terminal.resize(body.cols, body.rows);
            sendJson(res, 200, { ok: true });
        } catch (err) {
            const code = err.statusCode || 500;
            sendJson(res, code, { error: err.message || 'Bad request' });
            if (code === 413) req.destroy();
        }
        return;
    }

    if (pathname === '/term/close') {
        if (req.method !== 'POST') {
            sendJson(res, 405, { error: 'Method not allowed' });
            return;
        }
        try {
            const body = await readJsonBody(req, 64 * 1024);
            const sid = getSessionId(req, urlObj, body);
            const session = httpSessions.get(sid);
            if (session) {
                session.terminal.destroy();
                httpSessions.delete(sid);
            }
            sendJson(res, 200, { ok: true });
        } catch (err) {
            const code = err.statusCode || 500;
            sendJson(res, code, { error: err.message || 'Bad request' });
            if (code === 413) req.destroy();
        }
        return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
});

const wss = new WebSocketServer({ server, path: '/term' });

wss.on('error', (err) => {
    if (err.code !== 'EADDRINUSE') {
        console.error('WSS error:', err);
    }
});

wss.on('connection', (ws) => {
    const terminal = createTerminalSession(
        (data) => {
            if (ws.readyState === ws.OPEN) ws.send(data);
        },
        () => {
            if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
                ws.close();
            }
        }
    );

    const heartbeatInterval = setInterval(() => {
        if (ws.readyState === ws.OPEN) {
            ws.ping();       // 照顾标准 WebSocket 协议
            ws.send('\x00'); // 照顾霸道的 CDN 缓存
        } else {
            clearInterval(heartbeatInterval);
        }
    }, 20000);

    ws.on('message', (message) => {
        const input = message.toString();
        if (input === '\x00') return; // 忽略心跳包

        // 处理前端发来的窗口尺寸调整指令
        if (input.startsWith('\x01{')) {
            try {
                const { cols, rows } = JSON.parse(input.slice(1));
                terminal.resize(cols, rows);
            } catch {}
            return;
        }

        terminal.handleInput(input);
    });

    ws.on('close', () => {
        clearInterval(heartbeatInterval);
        terminal.destroy();
    });
});

function shutdown() {
    clearInterval(sessionGcInterval);
    for (const s of httpSessions.values()) {
        try { s.terminal.destroy(); } catch {}
    }
    httpSessions.clear();
    stopCloudflareTunnel();
    wss.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
        console.log(`Port ${PORT} in use, retrying in 1s...`);
        setTimeout(() => {
            server.close();
            server.listen(PORT, '0.0.0.0');
        }, 1000);
    } else {
        throw err;
    }
});

server.requestTimeout = 0;     // 取消整个请求的总时长限制
server.headersTimeout = 60000; // 仅保留请求头超时（60 秒）

server.listen(PORT, () => {
    console.log(`HTTPS/WS Terminal server running on port ${PORT}`);
    startCloudflareTunnel(cfToken);
});
