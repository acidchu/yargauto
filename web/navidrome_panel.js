/* Navidrome panel added to the Auto Charter page: log in, search, click a song
   to load it. Songs are handed to the page's own file input, so they are
   charted exactly as if you had picked the file yourself. */
(() => {
  const rail = document.querySelector('.rail');
  const box = document.createElement('section');
  box.className = 'box';
  box.setAttribute('aria-label', 'Navidrome');
  box.innerHTML = `
    <h2>Navidrome</h2>
    <form id="nv-login" class="fields">
      <div class="field wide"><label for="nv-server">Server</label><input id="nv-server" autocomplete="url"></div>
      <div class="field"><label for="nv-user">Username</label><input id="nv-user" autocomplete="username"></div>
      <div class="field"><label for="nv-pass">Password</label><input id="nv-pass" type="password" autocomplete="current-password"></div>
      <div class="field wide"><button class="btn" id="nv-go">Log in</button></div>
    </form>
    <form id="nv-search" class="row" hidden>
      <div class="field" style="flex:1"><input id="nv-query" placeholder="Search songs or artists" aria-label="Search songs or artists"></div>
      <button class="btn sm">Search</button>
      <button class="btn sm" type="button" id="nv-switch">Log out</button>
    </form>
    <div id="nv-results" style="display:flex;flex-direction:column;gap:4px;max-height:300px;overflow:auto"></div>
    <p class="hint" id="nv-note" role="status"></p>`;
  rail.prepend(box);

  const el = (id) => document.getElementById(id);

  /* Save location: type or paste a folder, or browse. The page keeps its own
     copy of the folder and only changes it through its "Change…" button, so
     hand it the typed path by answering that button's folder picker. */
  const place = document.createElement('section');
  place.className = 'box';
  place.setAttribute('aria-label', 'Save location');
  place.innerHTML = `
    <h2>Save location</h2>
    <form id="sl-form" class="fields">
      <div class="field wide"><input id="sl-path" aria-label="Save location" spellcheck="false" autocomplete="off" placeholder="D:\\YARG\\songs or /home/you/songs"></div>
      <div class="field"><button class="btn sm">Use this folder</button></div>
      <div class="field"><button class="btn sm" type="button" id="sl-browse">Browse…</button></div>
    </form>
    <p class="hint" id="sl-note" role="status">Charts are saved here when you click Save.</p>`;
  box.after(place);

  // The folder is on the computer running the server, so the server remembers it
  // and every device that opens the page gets the same one.
  const call = async (path, body) => {
    const r = await fetch('/api/' + path, { method: body ? 'POST' : 'GET', headers: { 'X-YAC-Token': window.__YAC__.token }, body: body && JSON.stringify(body) });
    return r.json();
  };
  const remember = (path) => call('location', { path });
  el('sl-path').value = localStorage.getItem('yac.songsDir') || '';
  const nativePick = window.yacPickFolder;
  let typed = null;
  window.yacPickFolder = async (current) => {
    if (typed !== null) { const path = typed; typed = null; return path; }
    const path = await nativePick(current);
    if (path) { el('sl-path').value = path; el('sl-note').textContent = 'Save location set.'; remember(path); }
    return path;
  };
  function usePath() {
    // Explorer's "Copy as path" wraps the path in quotes
    const path = el('sl-path').value.trim().replace(/^"(.*)"$/, '$1');
    // a Windows drive or network path, or a Linux path
    if (!/^([A-Za-z]:\\|\\\\[^\\]+\\[^\\]+|\/)/.test(path)) {
      el('sl-note').textContent = 'Enter a full path, like D:\\YARG\\songs or /home/you/songs.';
      return;
    }
    el('sl-path').value = path;
    typed = path;
    el('pickDir').click();
    el('sl-note').textContent = 'Save location set.';
    remember(path);
  }
  el('sl-form').addEventListener('submit', (e) => { e.preventDefault(); usePath(); });
  el('sl-path').addEventListener('change', usePath);
  el('sl-browse').addEventListener('click', () => el('pickDir').click());

  call('location').then(({ path }) => {
    if (path) { typed = path; el('sl-path').value = path; el('pickDir').click(); }
    else if (el('sl-path').value) remember(el('sl-path').value);
  });
  call('info').then((info) => {
    if (!info.browse) {
      // no folder window: it would open on another computer, or there's no screen
      el('sl-browse').hidden = true;
      el('pickDir').hidden = true;
    }
    if (!info.local) {
      el('showFolder').style.display = 'none';
      el('sl-note').textContent = 'This is a folder on the computer running Auto Charter.';
    } else if (info.lan) {
      const phone = document.createElement('p');
      phone.className = 'hint';
      phone.textContent = `On your phone, open ${info.addresses.join(' or ')} and enter the code ${info.code}.`;
      place.append(phone);
    }
  });
  const note = (text) => { el('nv-note').textContent = text || ''; };
  const headers = { 'X-YAC-Token': window.__YAC__.token };
  async function api(path, body) {
    const r = await fetch('/api/navi/' + path, { method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Request failed');
    return j;
  }
  function show(loggedIn, user) {
    el('nv-login').hidden = loggedIn;
    el('nv-search').hidden = !loggedIn;
    if (loggedIn) note('Logged in as ' + user + '.');
  }
  // the page's own .fields rule would otherwise override the hidden attribute
  const style = document.createElement('style');
  style.textContent = '#nv-login[hidden], #nv-search[hidden] { display: none !important; }';
  document.head.append(style);

  api('status').then((s) => {
    el('nv-server').value = s.server;
    el('nv-user').value = s.user || localStorage.getItem('yac.naviUser') || '';
    if (s.user) show(true, s.user);
  }).catch((e) => note(e.message));

  el('nv-login').addEventListener('submit', async (e) => {
    e.preventDefault();
    note('Logging in…');
    try {
      const s = await api('login', { server: el('nv-server').value, user: el('nv-user').value.trim(), password: el('nv-pass').value });
      el('nv-pass').value = '';
      localStorage.setItem('yac.naviUser', s.user);
      el('nv-server').value = s.server;
      show(true, s.user);
      el('nv-query').focus();
    } catch (err) { note(err.message); }
  });
  el('nv-switch').addEventListener('click', () => { el('nv-results').textContent = ''; note(''); show(false); });

  el('nv-search').addEventListener('submit', async (e) => {
    e.preventDefault();
    const query = el('nv-query').value.trim();
    if (!query) return;
    note('Searching…');
    try {
      const { songs } = await api('search', { query });
      el('nv-results').textContent = '';
      for (const song of songs) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn sm';
        b.style.cssText = 'text-align:left;flex:none';
        const secs = Math.round(song.duration || 0);
        const title = document.createElement('div');
        title.textContent = song.title || 'Untitled';
        const sub = document.createElement('div');
        sub.className = 'hint';
        sub.textContent = [song.artist, song.album, `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`].filter(Boolean).join(' · ');
        b.append(title, sub);
        b.addEventListener('click', () => load(song));
        el('nv-results').append(b);
      }
      note(songs.length ? `${songs.length} song(s). Click one to chart it.` : 'Nothing found.');
    } catch (err) { note(err.message); }
  });

  let loading = false;
  async function load(song) {
    if (loading || !el('busy').hidden) { note('Still working on the current song. Try again in a moment.'); return; }
    loading = true;
    note('Downloading ' + song.title + '…');
    try {
      const r = await fetch('/api/navi/song?id=' + encodeURIComponent(song.id), { headers });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Download failed');
      const name = decodeURIComponent(r.headers.get('X-File-Name') || 'song.mp3');
      const files = new DataTransfer();
      files.items.add(new File([await r.arrayBuffer()], name));
      el('file').files = files.files;
      el('file').dispatchEvent(new Event('change'));
      note('Loaded ' + song.title + '.');
    } catch (err) { note(err.message); } finally { loading = false; }
  }
})();
