// A small Google Drive client — only what PromptPad's sync needs, and only the
// hidden "appDataFolder" space: files there belong to this app, are invisible in
// the user's Drive UI, and are reachable with the narrow `drive.appdata` scope.
//
// It knows nothing about notes. It lists, reads, writes and deletes files, and
// it is honest about failure: every error carries a `code` the engine can act on
//   'auth'     the token is no good and refreshing it didn't help
//   'network'  there is no route to Google right now
//   'quota'    Drive asked us to slow down and we gave up waiting
//   'http'     anything else, with `status`
'use strict';

class CloudError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'CloudError';
    this.code = code;
    if (status) this.status = status;
  }
}

const SPACE = 'appDataFolder';
const RESUMABLE_OVER = 4 * 1024 * 1024; // multipart is limited to 5 MB; switch early

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createDrive({ fetchFn, getToken, base = 'https://www.googleapis.com', sleepFn = sleep, retries = 4 }) {
  async function send(method, url, { headers = {}, body, expect = 'json' } = {}) {
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        const token = await getToken(refreshed);
        res = await fetchFn(url, {
          method,
          headers: Object.assign({ Authorization: 'Bearer ' + token }, headers),
          body
        });
      } catch (e) {
        if (e && e.name === 'CloudError') throw e;
        if (attempt < 2) { await sleepFn(400 * (attempt + 1)); continue; }
        throw new CloudError('network', String((e && e.message) || e));
      }

      if (res.status === 401 && !refreshed) { refreshed = true; continue; }
      if (res.status === 401) throw new CloudError('auth', 'Google rejected the sign-in', 401);

      if (res.ok) {
        if (expect === 'none') return null;
        if (expect === 'bytes') return Buffer.from(await res.arrayBuffer());
        if (expect === 'response') return res;
        const text = await res.text();
        return text ? JSON.parse(text) : null;
      }

      // Drive signals "slow down" with 429, and with 403 + a rate-limit reason.
      let detail = '';
      try { detail = await res.text(); } catch (e) { /* ignore */ }
      const rate = res.status === 429 || (res.status === 403 && /rateLimit|quota/i.test(detail));
      if ((rate || res.status >= 500) && attempt < retries) {
        await sleepFn(Math.min(16000, 1000 * Math.pow(2, attempt)) + Math.floor(Math.random() * 250));
        continue;
      }
      if (rate) throw new CloudError('quota', 'Google is limiting requests right now', res.status);
      if (res.status === 403 && /insufficient|scope/i.test(detail)) throw new CloudError('auth', 'Missing Drive permission', 403);
      throw new CloudError('http', 'Drive answered ' + res.status + (detail ? ': ' + detail.slice(0, 200) : ''), res.status);
    }
  }

  const FIELDS = 'id,name,version,modifiedTime,size,md5Checksum';

  // Every file in the app's folder. Paged, because a note-per-file layout plus
  // attachments can pass Drive's 1000-per-page ceiling.
  async function list() {
    const out = [];
    let pageToken = '';
    do {
      const url = base + '/drive/v3/files?spaces=' + SPACE + '&pageSize=1000' +
        '&fields=' + encodeURIComponent('nextPageToken,files(' + FIELDS + ')') +
        (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '');
      const j = await send('GET', url);
      (j.files || []).forEach((f) => out.push(f));
      pageToken = j.nextPageToken || '';
    } while (pageToken);
    return out;
  }

  const meta = (id) => send('GET', base + '/drive/v3/files/' + encodeURIComponent(id) +
    '?fields=' + encodeURIComponent(FIELDS));

  const download = (id) => send('GET', base + '/drive/v3/files/' + encodeURIComponent(id) + '?alt=media', { expect: 'bytes' });

  const remove = (id) => send('DELETE', base + '/drive/v3/files/' + encodeURIComponent(id), { expect: 'none' });

  function multipart(metadata, bytes, mime) {
    const boundary = 'ppsync' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    const head = Buffer.from(
      '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
      JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: ' + mime + '\r\n\r\n', 'utf8');
    const tail = Buffer.from('\r\n--' + boundary + '--', 'utf8');
    return { type: 'multipart/related; boundary=' + boundary, body: Buffer.concat([head, bytes, tail]) };
  }

  // Start a resumable upload and send the whole body in one request. It is only
  // used for big attachments, where multipart would be refused.
  async function resumable(method, url, metadata, bytes, mime) {
    const init = await send(method, url, {
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mime,
        'X-Upload-Content-Length': String(bytes.length)
      },
      body: JSON.stringify(metadata),
      expect: 'response'
    });
    const session = init.headers.get('location');
    if (!session) throw new CloudError('http', 'Drive gave no upload session');
    return send('PUT', session, { headers: { 'Content-Type': mime }, body: bytes });
  }

  const UP = base + '/upload/drive/v3/files';
  const RET = 'fields=' + encodeURIComponent(FIELDS);

  async function create(name, data, mime = 'application/json') {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const metadata = { name, parents: [SPACE], mimeType: mime };
    if (bytes.length > RESUMABLE_OVER) return resumable('POST', UP + '?uploadType=resumable&' + RET, metadata, bytes, mime);
    const mp = multipart(metadata, bytes, mime);
    return send('POST', UP + '?uploadType=multipart&' + RET, { headers: { 'Content-Type': mp.type }, body: mp.body });
  }

  async function update(id, data, mime = 'application/json') {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const url = UP + '/' + encodeURIComponent(id);
    if (bytes.length > RESUMABLE_OVER) return resumable('PATCH', url + '?uploadType=resumable&' + RET, {}, bytes, mime);
    return send('PATCH', url + '?uploadType=media&' + RET, { headers: { 'Content-Type': mime }, body: bytes });
  }

  return { list, meta, download, create, update, remove };
}

module.exports = { createDrive, CloudError, SPACE };
