// Syncro Docs front end: routing, sign-in, library and user admin.
import { api, uploadFiles, esc, fmtSize, fmtWhen, toast } from './api.js';
import { icon } from './icons.js';
import { h, openModal, confirmDialog, promptDialog, actionMenu, pickFolder } from './ui.js';
import { editTags } from './tags.js';
import { openViewer } from './viewer.js';
import { exportDialog, canExport } from './export-ui.js';

const root = document.getElementById('app');
let me = null;
let cleanup = null;

// ---------- routing ----------
function parseRoute() {
  const raw = location.hash.replace(/^#/, '') || '/';
  const [path, qs] = raw.split('?');
  const params = new URLSearchParams(qs || '');
  const parts = path.split('/').filter(Boolean);
  if (parts[0] === 'd' && parts[1]) return { view: 'doc', id: parts[1] };
  if (parts[0] === 'f' && parts[1]) return { view: 'library', folder: parts[1], params };
  if (parts[0] === 'search') return { view: 'library', folder: null, params, search: true };
  if (parts[0] === 'users') return { view: 'users' };
  return { view: 'library', folder: null, params };
}

async function route() {
  if (cleanup) { try { cleanup(); } catch { /* ignore */ } cleanup = null; }
  document.querySelectorAll('.overlay, .popover').forEach((o) => o.remove());
  if (!me) return renderLogin();
  const r = parseRoute();
  if (r.view === 'doc') {
    root.innerHTML = '';
    cleanup = await openViewer(root, r.id, { me, onBack: goBackToLibrary, onMore: docMenu });
    return;
  }
  if (r.view === 'users') return renderUsers();
  return renderLibrary(r);
}

let lastLibraryHash = null;
function goBackToLibrary(doc) {
  // Return to where the user came from, or to the file's own folder if they opened a link directly.
  if (lastLibraryHash) location.hash = lastLibraryHash;
  else location.hash = doc?.folder_id ? `#/f/${doc.folder_id}` : '#/';
}

window.addEventListener('hashchange', route);
window.addEventListener('auth-expired', () => { me = null; toast('Your session has ended — please sign in again'); renderLogin(); });

// ---------- sign in ----------
function renderLogin() {
  root.innerHTML = `
    <div class="login-wrap">
      <form class="login-card">
        <div class="login-brand"><img src="/icon.svg" alt="" width="44" height="44"><div><strong>Syncro Docs</strong><span>Staff document library</span></div></div>
        <label class="lbl" for="em">Email</label>
        <input class="input" id="em" type="email" autocomplete="username" required autofocus>
        <label class="lbl" for="pw">Password</label>
        <input class="input" id="pw" type="password" autocomplete="current-password" required>
        <p class="form-error" hidden></p>
        <button class="btn primary block" type="submit">Sign in</button>
      </form>
    </div>`;
  const form = root.querySelector('form');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = form.querySelector('.form-error');
    err.hidden = true;
    const btn = form.querySelector('button');
    btn.disabled = true;
    try {
      const r = await api('/api/auth/login', { method: 'POST', body: { email: form.em.value, password: form.pw.value } });
      me = r.user;
      route();
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    } finally { btn.disabled = false; }
  });
}

// ---------- shared header ----------
function headerHtml(searchValue = '') {
  return `<header class="topbar">
    <a class="brand" href="#/"><img src="/icon.svg" alt="" width="30" height="30"><span>Syncro Docs</span></a>
    <form class="search" role="search">
      ${icon('search', 18)}
      <input type="search" name="q" placeholder="Search files and tags" value="${esc(searchValue)}" enterkeyhint="search">
    </form>
    <button class="icon-btn user-btn" aria-label="Account">${icon('user')}</button>
  </header>`;
}

function wireHeader(el) {
  el.querySelector('.search').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = e.target.q.value.trim();
    location.hash = q ? `#/search?q=${encodeURIComponent(q)}` : '#/';
  });
  el.querySelector('.user-btn').addEventListener('click', (e) => {
    const items = [
      { icon: 'key', label: 'Change password', onClick: changePassword },
    ];
    if (me.role === 'admin') items.push({ icon: 'users', label: 'Manage staff', onClick: () => { location.hash = '#/users'; } });
    items.push({ icon: 'logout', label: 'Sign out', danger: true, onClick: async () => { await api('/api/auth/logout', { method: 'POST' }); me = null; renderLogin(); } });
    actionMenu(e.currentTarget, items, me.name);
  });
}

async function changePassword() {
  const form = h(`<form class="stack">
    <label class="lbl">Current password</label><input class="input" type="password" name="cur" autocomplete="current-password" autofocus>
    <label class="lbl">New password (10+ characters)</label><input class="input" type="password" name="nw" autocomplete="new-password" minlength="10">
  </form>`);
  openModal({
    title: 'Change password', content: form,
    actions: [{ label: 'Cancel' }, {
      label: 'Change', kind: 'primary', onClick: async () => {
        try {
          await api('/api/auth/password', { method: 'POST', body: { current: form.cur.value, next: form.nw.value } });
          toast('Password changed');
        } catch (e) { toast(e.message, 'error'); return false; }
      },
    }],
  });
}

// ---------- library ----------
let sortMode = localStorage.getItem('sd_sort') || 'recent';

async function renderLibrary(r) {
  lastLibraryHash = location.hash || '#/';
  const q = r.params?.get('q') || '';
  const tag = r.params?.get('tag') || '';
  root.innerHTML = `${headerHtml(q)}
    <main class="library">
      <div class="lib-head">
        <nav class="crumbs"></nav>
        <div class="lib-actions">
          <button class="btn ghost sort-btn" title="Sort">${icon('sort', 18)}<span class="hide-sm">Sort</span></button>
          <button class="btn ghost new-folder">${icon('folderPlus', 18)}<span class="hide-sm">New folder</span></button>
          <button class="btn primary upload-btn hide-sm">${icon('upload', 18)}<span>Upload</span></button>
        </div>
      </div>
      <div class="tagbar"></div>
      <ul class="items"><li class="loading">Loading…</li></ul>
    </main>
    <button class="fab show-sm" aria-label="Upload files">${icon('upload', 26)}</button>
    <input type="file" class="file-input" multiple hidden accept=".pdf,application/pdf,image/*,.doc,.docx,.xls,.xlsx,.csv,.txt,.dwg,.zip">
    <div class="drop-hint">${icon('upload', 40)}<span>Drop files to upload</span></div>`;
  wireHeader(root);

  const folderId = r.folder ? parseInt(r.folder, 10) : null;
  const params = new URLSearchParams();
  if (folderId) params.set('folder', folderId);
  if (q) params.set('q', q);
  if (tag) params.set('tag', tag);
  if (sortMode !== 'recent') params.set('sort', sortMode);

  const fileInput = root.querySelector('.file-input');
  const startUpload = () => fileInput.click();
  root.querySelector('.upload-btn').addEventListener('click', startUpload);
  root.querySelector('.fab').addEventListener('click', startUpload);
  fileInput.addEventListener('change', () => { if (fileInput.files.length) doUpload([...fileInput.files], folderId); fileInput.value = ''; });
  root.querySelector('.new-folder').addEventListener('click', async () => {
    const name = await promptDialog('New folder', { placeholder: 'e.g. 2027 Jobs / Wellington High', okLabel: 'Create' });
    if (!name) return;
    try { await api('/api/folders', { method: 'POST', body: { name, parent_id: folderId } }); route(); } catch (e) { toast(e.message, 'error'); }
  });
  root.querySelector('.sort-btn').addEventListener('click', (e) => {
    const set = (m) => () => { sortMode = m; localStorage.setItem('sd_sort', m); route(); };
    actionMenu(e.currentTarget, [
      { icon: sortMode === 'recent' ? 'check' : 'refresh', label: 'Recently changed', onClick: set('recent') },
      { icon: sortMode === 'name' ? 'check' : 'text', label: 'Name', onClick: set('name') },
      { icon: sortMode === 'size' ? 'check' : 'file', label: 'Size', onClick: set('size') },
    ], 'Sort by');
  });
  wireDrop(folderId);

  let data;
  try {
    [data] = await Promise.all([api(`/api/library?${params}`), loadTagbar(tag, q)]);
  } catch (e) {
    root.querySelector('.items').innerHTML = `<li class="empty">${esc(e.message)}</li>`;
    return;
  }

  const crumbs = root.querySelector('.crumbs');
  if (data.search) {
    crumbs.innerHTML = `<a href="#/">${icon('back', 18)} All files</a><span class="sep">/</span><strong>${data.documents.length} result${data.documents.length === 1 ? '' : 's'}${q ? ` for “${esc(q)}”` : ''}${tag ? ` tagged ${esc(tag)}` : ''}</strong>`;
    root.querySelector('.new-folder').hidden = true;
  } else {
    crumbs.innerHTML = [`<a href="#/">All files</a>`, ...data.breadcrumb.map((c, i) => i === data.breadcrumb.length - 1
      ? `<strong>${esc(c.name)}</strong>` : `<a href="#/f/${c.id}">${esc(c.name)}</a>`)].join('<span class="sep">/</span>');
  }

  const list = root.querySelector('.items');
  list.innerHTML = '';
  for (const f of data.folders) list.appendChild(folderRow(f));
  for (const d of data.documents) list.appendChild(docRow(d, data.search));
  if (!data.folders.length && !data.documents.length) {
    list.innerHTML = `<li class="empty">${data.search ? 'Nothing matches that search.' : `${icon('upload', 36)}<p>This folder is empty.</p><p class="muted">Tap upload to add PDFs, photos or other documents.</p>`}</li>`;
  }
}

async function loadTagbar(active, q) {
  const bar = root.querySelector('.tagbar');
  try {
    const { tags } = await api('/api/tags');
    if (!tags.length) { bar.hidden = true; return; }
    bar.innerHTML = `${icon('tag', 16)}` + tags.map((t) => {
      const on = t.name === active;
      const href = on ? (q ? `#/search?q=${encodeURIComponent(q)}` : '#/') : `#/search?tag=${encodeURIComponent(t.name)}${q ? `&q=${encodeURIComponent(q)}` : ''}`;
      return `<a class="chip ${on ? 'on' : ''}" href="${href}">${esc(t.name)} <span class="count">${t.count}</span></a>`;
    }).join('');
  } catch { bar.hidden = true; }
}

function folderRow(f) {
  const li = h(`<li class="item folder">
    <a class="item-main" href="#/f/${f.id}">
      <span class="item-icon folder-ic">${icon('folder')}</span>
      <span class="item-text"><span class="item-name">${esc(f.name)}</span>
      <span class="item-meta">${f.folder_count ? `${f.folder_count} folder${f.folder_count === 1 ? '' : 's'} · ` : ''}${f.doc_count} file${f.doc_count === 1 ? '' : 's'}</span></span>
    </a>
    <button class="icon-btn more" aria-label="Folder options">${icon('more')}</button>
  </li>`);
  li.querySelector('.more').addEventListener('click', (e) => actionMenu(e.currentTarget, [
    { icon: 'edit', label: 'Rename', onClick: async () => {
      const name = await promptDialog('Rename folder', { value: f.name });
      if (name) { try { await api(`/api/folders/${f.id}`, { method: 'PATCH', body: { name } }); route(); } catch (err) { toast(err.message, 'error'); } }
    } },
    { icon: 'move', label: 'Move', onClick: async () => {
      const dest = await pickFolder(`Move “${f.name}” to…`, f.id);
      if (dest === undefined) return;
      try { await api(`/api/folders/${f.id}`, { method: 'PATCH', body: { parent_id: dest } }); route(); } catch (err) { toast(err.message, 'error'); }
    } },
    { icon: 'trash', label: 'Delete', danger: true, onClick: async () => {
      if (!await confirmDialog('Delete folder?', `“${f.name}” must be empty before it can be deleted.`, { okLabel: 'Delete', danger: true })) return;
      try { await api(`/api/folders/${f.id}`, { method: 'DELETE' }); route(); } catch (err) { toast(err.message, 'error'); }
    } },
  ], f.name));
  return li;
}

function typeBadge(mime, name) {
  if (mime === 'application/pdf') return '<span class="item-icon type pdf">PDF</span>';
  if (mime.startsWith('image/')) return `<span class="item-icon type img">${icon('image')}</span>`;
  const ext = (name.split('.').pop() || '').slice(0, 4).toUpperCase();
  return `<span class="item-icon type other">${esc(ext || 'FILE')}</span>`;
}

function docRow(d, showFolder) {
  const li = h(`<li class="item doc">
    <a class="item-main" href="#/d/${d.id}">
      ${typeBadge(d.mime, d.name)}
      <span class="item-text">
        <span class="item-name">${esc(d.name)}</span>
        <span class="item-meta">${showFolder ? `${icon('folder', 13)} ${esc(d.folder_name || 'Top level')} · ` : ''}${fmtSize(d.size)} · ${fmtWhen(d.updated_at)}${d.uploaded_by_name ? ` · ${esc(d.uploaded_by_name)}` : ''}</span>
        ${d.tags.length || d.markup_count || d.open_comments ? `<span class="item-tags">
          ${d.markup_count ? `<span class="badge">${icon('pen', 12)} ${d.markup_count}</span>` : ''}
          ${d.open_comments ? `<span class="badge warn">${icon('comment', 12)} ${d.open_comments}</span>` : ''}
          ${d.tags.map((t) => `<span class="chip sm">${esc(t)}</span>`).join('')}</span>` : ''}
      </span>
    </a>
    <button class="icon-btn more" aria-label="File options">${icon('more')}</button>
  </li>`);
  li.querySelector('.more').addEventListener('click', (e) => docMenu(e.currentTarget, d, route));
  return li;
}

export function docMenu(anchor, d, after, extra = []) {
  const items = [
    ...extra,
    { icon: 'tag', label: 'Tags', onClick: async () => { if (await editTags(d)) after(); } },
    { icon: 'edit', label: 'Rename', onClick: async () => {
      const name = await promptDialog('Rename file', { value: d.name });
      if (name) { try { await api(`/api/documents/${d.id}`, { method: 'PATCH', body: { name } }); after(); } catch (err) { toast(err.message, 'error'); } }
    } },
    { icon: 'move', label: 'Move to folder', onClick: async () => {
      const dest = await pickFolder(`Move “${d.name}” to…`);
      if (dest === undefined) return;
      try { await api(`/api/documents/${d.id}`, { method: 'PATCH', body: { folder_id: dest } }); toast('Moved'); after(); } catch (err) { toast(err.message, 'error'); }
    } },
    { icon: 'download', label: 'Download original', onClick: () => { location.href = `/api/documents/${d.id}/file?download=1`; } },
  ];
  if (canExport(d)) {
    items.splice(extra.length, 0, { icon: 'file', label: 'Export PDF with markups', onClick: () => exportDialog(d, {
      onSaved: (nd) => { if (parseRoute().view === 'library') route(); else toastOpen(nd); },
    }) });
  }
  if (me.role === 'admin' || d.uploaded_by === me.id) {
    items.push({ icon: 'trash', label: 'Delete', danger: true, onClick: async () => {
      if (!await confirmDialog('Delete file?', `“${d.name}” and all its markups and comments will be permanently deleted.`, { okLabel: 'Delete', danger: true })) return;
      try { await api(`/api/documents/${d.id}`, { method: 'DELETE' }); toast('Deleted'); after(true); } catch (err) { toast(err.message, 'error'); }
    } });
  }
  actionMenu(anchor, items, d.name);
}

function toastOpen(nd) {
  // After saving an export from the viewer, offer to jump to it.
  openModal({
    title: 'Copy saved', content: `<p>“${esc(nd.name)}” is in the same folder.</p>`,
    actions: [{ label: 'Stay here' }, { label: 'Open it', kind: 'primary', onClick: () => { location.hash = `#/d/${nd.id}`; } }],
  });
}

// ---------- uploads ----------
function uploadTray() {
  let tray = document.querySelector('.upload-tray');
  if (!tray) { tray = h('<div class="upload-tray"></div>'); document.body.appendChild(tray); }
  return tray;
}

async function doUpload(files, folderId) {
  const tray = uploadTray();
  const label = files.length === 1 ? files[0].name : `${files.length} files`;
  const row = h(`<div class="up-row"><div class="up-text"><span class="up-name">${esc(label)}</span><span class="up-pct">0%</span></div><div class="bar"><i></i></div></div>`);
  tray.appendChild(row);
  try {
    await uploadFiles(files, folderId, (p) => {
      row.querySelector('i').style.width = `${Math.round(p * 100)}%`;
      row.querySelector('.up-pct').textContent = p >= 1 ? 'Saving…' : `${Math.round(p * 100)}%`;
    });
    row.classList.add('done');
    row.querySelector('.up-pct').textContent = 'Done';
    toast(`Uploaded ${label}`);
    if (parseRoute().view === 'library') route();
  } catch (e) {
    row.classList.add('failed');
    row.querySelector('.up-pct').textContent = 'Failed';
    toast(e.message, 'error');
  }
  setTimeout(() => { row.remove(); if (!tray.children.length) tray.remove(); }, 3000);
}

function wireDrop(folderId) {
  let depth = 0;
  const hint = root.querySelector('.drop-hint');
  const onEnter = (e) => { if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); depth++; hint.classList.add('show'); } };
  const onLeave = () => { depth = Math.max(0, depth - 1); if (!depth) hint.classList.remove('show'); };
  const onOver = (e) => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); };
  const onDrop = (e) => {
    e.preventDefault(); depth = 0; hint.classList.remove('show');
    const files = [...(e.dataTransfer?.files || [])];
    if (files.length) doUpload(files, folderId);
  };
  window.addEventListener('dragenter', onEnter);
  window.addEventListener('dragleave', onLeave);
  window.addEventListener('dragover', onOver);
  window.addEventListener('drop', onDrop);
  cleanup = () => {
    window.removeEventListener('dragenter', onEnter);
    window.removeEventListener('dragleave', onLeave);
    window.removeEventListener('dragover', onOver);
    window.removeEventListener('drop', onDrop);
  };
}

// ---------- staff admin ----------
async function renderUsers() {
  if (me.role !== 'admin') { location.hash = '#/'; return; }
  root.innerHTML = `${headerHtml()}
    <main class="library">
      <div class="lib-head"><nav class="crumbs"><a href="#/">${icon('back', 18)} All files</a><span class="sep">/</span><strong>Staff accounts</strong></nav>
      <div class="lib-actions"><button class="btn primary add-user">${icon('plus', 18)}<span>Add staff</span></button></div></div>
      <ul class="items users"><li class="loading">Loading…</li></ul>
    </main>`;
  wireHeader(root);
  root.querySelector('.add-user').addEventListener('click', addUser);
  const { users } = await api('/api/users');
  const list = root.querySelector('.users');
  list.innerHTML = '';
  for (const u of users) {
    const li = h(`<li class="item ${u.active ? '' : 'inactive'}">
      <div class="item-main"><span class="item-icon folder-ic">${icon('user')}</span>
      <span class="item-text"><span class="item-name">${esc(u.name)} ${u.role === 'admin' ? '<span class="chip sm">admin</span>' : ''} ${u.active ? '' : '<span class="chip sm">disabled</span>'}</span>
      <span class="item-meta">${esc(u.email)}</span></span></div>
      <button class="icon-btn more" aria-label="Options">${icon('more')}</button></li>`);
    const patch = async (body, msg) => { try { await api(`/api/users/${u.id}`, { method: 'PATCH', body }); toast(msg); renderUsers(); } catch (e) { toast(e.message, 'error'); } };
    li.querySelector('.more').addEventListener('click', (e) => actionMenu(e.currentTarget, [
      { icon: 'key', label: 'Reset password', onClick: async () => {
        const pw = await promptDialog(`New password for ${u.name}`, { label: 'At least 10 characters', okLabel: 'Set password' });
        if (pw) patch({ password: pw }, 'Password reset — they will need to sign in again');
      } },
      { icon: 'users', label: u.role === 'admin' ? 'Make staff (not admin)' : 'Make admin', onClick: () => patch({ role: u.role === 'admin' ? 'staff' : 'admin' }, 'Role updated') },
      { icon: u.active ? 'x' : 'check', label: u.active ? 'Disable account' : 'Enable account', danger: u.active, onClick: () => patch({ active: !u.active }, u.active ? 'Account disabled' : 'Account enabled') },
    ], u.name));
    list.appendChild(li);
  }
}

function addUser() {
  const form = h(`<form class="stack">
    <label class="lbl">Name</label><input class="input" name="nm" autofocus>
    <label class="lbl">Email</label><input class="input" name="em" type="email" autocapitalize="none">
    <label class="lbl">Temporary password (10+ characters)</label><input class="input" name="pw" type="text" autocapitalize="none" autocomplete="off">
    <label class="check"><input type="checkbox" name="ad"> Admin (can manage staff and delete any file)</label>
  </form>`);
  openModal({
    title: 'Add staff', content: form,
    actions: [{ label: 'Cancel' }, {
      label: 'Add', kind: 'primary', onClick: async () => {
        try {
          await api('/api/users', { method: 'POST', body: { name: form.nm.value, email: form.em.value, password: form.pw.value, role: form.ad.checked ? 'admin' : 'staff' } });
          toast('Staff account created');
          renderUsers();
        } catch (e) { toast(e.message, 'error'); return false; }
      },
    }],
  });
}

// ---------- boot ----------
(async () => {
  try { me = (await api('/api/auth/me')).user; } catch { me = null; }
  route();
})();
