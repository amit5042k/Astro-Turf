// Astro Turf local server: serves the app and runs the per-user chat.
//
// Every registered user's chat is stored as a plain text file on the desktop:
//   <CHAT_DIR>/<username>.txt        (default CHAT_DIR = ~/Desktop/AstroTurf-Chats)
// Messages typed in the chat are appended to that file. The folder is watched, so
// any change to the file made outside the app (editing it in Notepad, VS Code, etc.)
// is pushed back to the user's open chat as updated history plus a notice.
//
// Run:  node server.js            (PORT=8000, CHAT_DIR=... to override)
// No dependencies; Node 18+.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};
const USERNAME_RE = /^[A-Za-z0-9_-]{3,32}$/;
const MAX_MESSAGE = 4000;
const MAX_BODY = 64 * 1024;
// Header line of each message in the file: [2026-12-01 14:05:09] username: text
const LINE_RE = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\] ([^:\n]{1,40}): ?(.*)$/;

export function defaultChatDir() {
  return path.join(os.homedir(), 'Desktop', 'AstroTurf-Chats');
}

const stamp = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

// Turn the text file back into chat history. Lines that don't start with a
// "[time] name:" header continue the previous message; text before any header
// (e.g. typed in by hand at the top) becomes a message from "file".
export function parseChatFile(text) {
  const messages = [];
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const m = LINE_RE.exec(line);
    if (m) messages.push({ time: m[1], author: m[2], text: m[3] });
    else if (messages.length) messages[messages.length - 1].text += `\n${line}`;
    else if (line.trim()) messages.push({ time: '', author: 'file', text: line });
  }
  for (const msg of messages) msg.text = msg.text.replace(/\n+$/, '');
  return messages;
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(password, salt, 64).toString('hex') };
}

export function createChatServer({ chatDir = process.env.CHAT_DIR || defaultChatDir(), staticRoot = ROOT } = {}) {
  fs.mkdirSync(chatDir, { recursive: true });
  const usersFile = path.join(chatDir, '.users.json');
  let users = {};
  try { users = JSON.parse(fs.readFileSync(usersFile, 'utf8')); } catch { /* first run */ }
  const saveUsers = () => fs.writeFileSync(usersFile, JSON.stringify(users, null, 2));

  const sessions = new Map(); // sid -> username
  const streams = new Map(); // username -> Set<res>
  const lastKnown = new Map(); // username -> file content we last saw/wrote
  const chatFile = (u) => path.join(chatDir, `${u}.txt`);
  const readChat = async (u) => { try { return await fsp.readFile(chatFile(u), 'utf8'); } catch { return ''; } };

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  };
  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
  const sessionUser = (req) => {
    const sid = /(?:^|;\s*)sid=([a-f0-9]{64})/.exec(req.headers.cookie || '')?.[1];
    return sid ? sessions.get(sid) : undefined;
  };
  const startSession = (res, username, status = 200) => {
    const sid = crypto.randomBytes(32).toString('hex');
    sessions.set(sid, username);
    send(res, status, { username, file: chatFile(username) },
      { 'Set-Cookie': `sid=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000` });
  };
  const broadcast = (username, payload) => {
    for (const res of streams.get(username) || []) res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  // Watch the folder (not each file) so editors that save by replacing the file are caught too.
  const pending = new Map();
  let watcher = null;
  try {
    watcher = fs.watch(chatDir, (_event, filename) => {
      const name = String(filename || '');
      if (!name.endsWith('.txt')) return;
      const username = name.slice(0, -4);
      if (!USERNAME_RE.test(username) || !users[username.toLowerCase()]) return;
      clearTimeout(pending.get(username));
      pending.set(username, setTimeout(async () => {
        pending.delete(username);
        const text = await readChat(username);
        if (text === lastKnown.get(username)) return; // our own write
        lastKnown.set(username, text);
        broadcast(username, { type: 'file-updated', at: stamp(), messages: parseChatFile(text) });
      }, 150));
    });
  } catch (e) { console.warn(`Could not watch ${chatDir}: ${e.message}`); }

  async function api(req, res, url) {
    const route = `${req.method} ${url.pathname}`;
    if (route === 'POST /api/register' || route === 'POST /api/login') {
      let body;
      try { body = await readBody(req); } catch { return send(res, 400, { error: 'Invalid request' }); }
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      if (!USERNAME_RE.test(username)) return send(res, 400, { error: 'Username: 3–32 letters, numbers, _ or -' });
      const key = username.toLowerCase();
      if (route === 'POST /api/register') {
        if (password.length < 6) return send(res, 400, { error: 'Password must be at least 6 characters' });
        if (users[key]) return send(res, 409, { error: 'That username is already registered' });
        users[key] = { username, ...hashPassword(password), created: new Date().toISOString() };
        saveUsers();
        const file = chatFile(username);
        if (!fs.existsSync(file)) {
          const intro = `[${stamp()}] system: Chat file created for ${username}\n`;
          await fsp.writeFile(file, intro);
          lastKnown.set(username, intro);
        }
        return startSession(res, username, 201);
      }
      const u = users[key];
      const ok = u && crypto.timingSafeEqual(Buffer.from(hashPassword(password, u.salt).hash, 'hex'), Buffer.from(u.hash, 'hex'));
      if (!ok) return send(res, 401, { error: 'Wrong username or password' });
      return startSession(res, u.username);
    }

    const username = sessionUser(req);
    if (route === 'GET /api/me') return username ? send(res, 200, { username, file: chatFile(username) }) : send(res, 401, { error: 'Not signed in' });
    if (!username) return send(res, 401, { error: 'Not signed in' });

    if (route === 'POST /api/logout') {
      const sid = /(?:^|;\s*)sid=([a-f0-9]{64})/.exec(req.headers.cookie || '')?.[1];
      sessions.delete(sid);
      return send(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
    }
    if (route === 'GET /api/chat') {
      const text = await readChat(username);
      lastKnown.set(username, text);
      return send(res, 200, { file: chatFile(username), messages: parseChatFile(text) });
    }
    if (route === 'POST /api/chat') {
      let body;
      try { body = await readBody(req); } catch { return send(res, 400, { error: 'Invalid request' }); }
      const text = String(body.text || '').replace(/\r\n?/g, '\n').trim();
      if (!text) return send(res, 400, { error: 'Message is empty' });
      if (text.length > MAX_MESSAGE) return send(res, 400, { error: `Message is longer than ${MAX_MESSAGE} characters` });
      // A continuation line that looks like a header would split the message when read back; indent it.
      const safe = text.split('\n').map((l, i) => (i && LINE_RE.test(l) ? ` ${l}` : l)).join('\n');
      const prev = await readChat(username);
      const entry = `${prev && !prev.endsWith('\n') ? '\n' : ''}[${stamp()}] ${username}: ${safe}\n`;
      const next = prev + entry;
      lastKnown.set(username, next);
      await fsp.appendFile(chatFile(username), entry);
      const messages = parseChatFile(next);
      broadcast(username, { type: 'history', messages });
      return send(res, 201, { messages });
    }
    if (route === 'GET /api/chat/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      if (!streams.has(username)) streams.set(username, new Set());
      streams.get(username).add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => { clearInterval(ping); streams.get(username)?.delete(res); });
      return undefined;
    }
    return send(res, 404, { error: 'Not found' });
  }

  async function serveStatic(req, res, url) {
    let rel = decodeURIComponent(url.pathname);
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.normalize(path.join(staticRoot, rel));
    const relToRoot = path.relative(staticRoot, file);
    if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot) || relToRoot.split(path.sep).some((p) => p.startsWith('.'))) {
      res.writeHead(404); return res.end('Not found');
    }
    try {
      const data = await fsp.readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch { res.writeHead(404); res.end('Not found'); }
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const handler = url.pathname.startsWith('/api/') ? api : serveStatic;
    Promise.resolve(handler(req, res, url)).catch((e) => {
      console.error(e);
      if (!res.headersSent) send(res, 500, { error: 'Server error' });
    });
  });
  server.on('close', () => watcher?.close());
  server.chatDir = chatDir;
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 8000;
  const server = createChatServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`Astro Turf running at http://localhost:${port}`);
    console.log(`Chat files are saved in ${server.chatDir}`);
  });
}
