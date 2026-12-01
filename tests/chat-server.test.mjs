import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createChatServer, parseChatFile } from '../server.js';

function start() {
  const chatDir = fs.mkdtempSync(path.join(os.tmpdir(), 'astroturf-chat-'));
  const server = createChatServer({ chatDir });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    let cookie = '';
    const call = async (p, body) => {
      const r = await fetch(base + p, body === undefined ? { headers: { cookie } }
        : { method: 'POST', headers: { 'Content-Type': 'application/json', cookie }, body: JSON.stringify(body) });
      const sc = r.headers.get('set-cookie');
      if (sc) cookie = sc.split(';')[0];
      return { status: r.status, data: await r.json() };
    };
    const stream = () => new Promise((res) => {
      const events = [];
      const req = http.get(`${base}/api/chat/stream`, { headers: { cookie } }, (resp) => {
        resp.setEncoding('utf8');
        resp.on('data', (chunk) => {
          for (const m of chunk.matchAll(/^data: (.*)$/gm)) events.push(JSON.parse(m[1]));
        });
        res({ events, close: () => req.destroy() });
      });
    });
    const stop = () => { server.closeAllConnections(); server.close(); fs.rmSync(chatDir, { recursive: true, force: true }); };
    resolve({ chatDir, call, stream, stop, base });
  }));
}
const waitFor = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 50)); }
  return false;
};

test('parseChatFile handles headers, multi-line messages and hand-typed text', () => {
  const msgs = parseChatFile('note at top\n[2026-12-01 10:00:00] asha: hello\nsecond line\n[2026-12-01 10:01:00] system: hi\n');
  assert.deepEqual(msgs.map((m) => [m.author, m.text]), [['file', 'note at top'], ['asha', 'hello\nsecond line'], ['system', 'hi']]);
});

test('registered user chat is saved to <username>.txt and external edits are pushed back', async () => {
  const s = await start();
  try {
    assert.equal((await s.call('/api/chat', { text: 'x' })).status, 401, 'must be signed in');
    assert.equal((await s.call('/api/register', { username: '../evil', password: 'secret1' })).status, 400);
    const reg = await s.call('/api/register', { username: 'Asha_1', password: 'secret1' });
    assert.equal(reg.status, 201);
    assert.equal(reg.data.file, path.join(s.chatDir, 'Asha_1.txt'));
    assert.equal((await s.call('/api/register', { username: 'asha_1', password: 'other12' })).status, 409);

    const st = await s.stream();
    const sent = await s.call('/api/chat', { text: 'What does this week hold for Leo lagna?\nThanks' });
    assert.equal(sent.status, 201);
    const file = fs.readFileSync(path.join(s.chatDir, 'Asha_1.txt'), 'utf8');
    assert.match(file, /\] Asha_1: What does this week hold for Leo lagna\?\nThanks\n$/);
    assert.ok(!fs.readFileSync(path.join(s.chatDir, '.users.json'), 'utf8').includes('secret1'), 'password is hashed');

    // Our own write must not be reported as an external change.
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(!st.events.some((e) => e.type === 'file-updated'));

    fs.appendFileSync(path.join(s.chatDir, 'Asha_1.txt'), '[2026-12-01 12:00:00] astrologer: Good week for career.\n');
    assert.ok(await waitFor(() => st.events.some((e) => e.type === 'file-updated')), 'external edit pushed to chat');
    const upd = st.events.find((e) => e.type === 'file-updated');
    assert.deepEqual(upd.messages.at(-1), { time: '2026-12-01 12:00:00', author: 'astrologer', text: 'Good week for career.' });
    st.close();

    const hist = await s.call('/api/chat');
    assert.equal(hist.data.messages.at(-1).author, 'astrologer');

    await s.call('/api/logout', {});
    assert.equal((await s.call('/api/chat')).status, 401);
    assert.equal((await s.call('/api/login', { username: 'asha_1', password: 'wrong12' })).status, 401);
    assert.equal((await s.call('/api/login', { username: 'asha_1', password: 'secret1' })).status, 200);

    const dot = await fetch(`${s.base}/.git/config`);
    assert.equal(dot.status, 404);
    assert.equal((await fetch(`${s.base}/index.html`)).status, 200);
  } finally { s.stop(); }
});
