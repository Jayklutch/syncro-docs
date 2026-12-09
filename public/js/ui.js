// Modals, bottom sheets and menus — built to work well with thumbs on a phone.
import { esc, api } from './api.js';
import { icon } from './icons.js';

const isNarrow = () => window.matchMedia('(max-width: 700px)').matches;

export function h(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

export function openModal({ title, content, actions = [], wide = false, sheet = false, onClose }) {
  const back = h(`<div class="overlay ${sheet ? 'as-sheet' : ''}">
    <div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title || '')}">
      ${title ? `<div class="modal-head"><h2>${esc(title)}</h2><button class="icon-btn close" aria-label="Close">${icon('x')}</button></div>` : ''}
      <div class="modal-body"></div>
      ${actions.length ? '<div class="modal-actions"></div>' : ''}
    </div></div>`);
  const body = back.querySelector('.modal-body');
  if (typeof content === 'string') body.innerHTML = content; else if (content) body.appendChild(content);

  let closed = false;
  const close = (result) => {
    if (closed) return;
    closed = true;
    back.classList.remove('open');
    back.style.pointerEvents = 'none';
    document.removeEventListener('keydown', onKey);
    setTimeout(() => back.remove(), 180);
    onClose?.(result);
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  back.addEventListener('pointerdown', (e) => { if (e.target === back) back._downOnBack = true; });
  back.addEventListener('click', (e) => { if (e.target === back && back._downOnBack) close(); back._downOnBack = false; });
  back.querySelector('.close')?.addEventListener('click', () => close());

  const bar = back.querySelector('.modal-actions');
  for (const a of actions) {
    const b = h(`<button class="btn ${a.kind || ''}">${esc(a.label)}</button>`);
    b.addEventListener('click', async () => {
      if (!a.onClick) return close();
      b.disabled = true;
      try {
        const r = await a.onClick();
        if (r !== false) close(r);
      } finally { b.disabled = false; }
    });
    bar.appendChild(b);
  }
  document.body.appendChild(back);
  requestAnimationFrame(() => back.classList.add('open'));
  setTimeout(() => back.querySelector('[autofocus]')?.focus(), 60);
  return { el: back, body, close };
}

export function confirmDialog(title, message, { okLabel = 'OK', danger = false } = {}) {
  return new Promise((resolve) => {
    let ok = false;
    openModal({
      title,
      content: `<p class="muted">${esc(message)}</p>`,
      actions: [
        { label: 'Cancel' },
        { label: okLabel, kind: danger ? 'danger' : 'primary', onClick: () => { ok = true; } },
      ],
      onClose: () => resolve(ok),
    });
  });
}

export function promptDialog(title, { value = '', label = '', placeholder = '', multiline = false, okLabel = 'Save' } = {}) {
  return new Promise((resolve) => {
    let result = null;
    const field = multiline
      ? `<textarea class="input" rows="4" placeholder="${esc(placeholder)}" autofocus>${esc(value)}</textarea>`
      : `<input class="input" value="${esc(value)}" placeholder="${esc(placeholder)}" autofocus>`;
    const form = h(`<form>${label ? `<label class="lbl">${esc(label)}</label>` : ''}${field}</form>`);
    const input = form.querySelector('.input');
    const m = openModal({
      title, content: form,
      actions: [
        { label: 'Cancel' },
        { label: okLabel, kind: 'primary', onClick: () => { const v = input.value.trim(); if (!v) { input.focus(); return false; } result = v; } },
      ],
      onClose: () => resolve(result),
    });
    form.addEventListener('submit', (e) => { e.preventDefault(); m.el.querySelector('.btn.primary').click(); });
    if (!multiline) setTimeout(() => input.select(), 80);
  });
}

// items: [{ icon, label, danger, onClick }] — shown as a bottom sheet on phones, popover on desktop.
export function actionMenu(anchor, items, title = '') {
  if (isNarrow() || !anchor) {
    const list = h('<div class="menu-list"></div>');
    const m = openModal({ title, content: list, sheet: true });
    for (const it of items) {
      const b = h(`<button class="menu-item ${it.danger ? 'danger' : ''}">${icon(it.icon || 'more')}<span>${esc(it.label)}</span></button>`);
      b.addEventListener('click', () => { m.close(); it.onClick(); });
      list.appendChild(b);
    }
    return;
  }
  document.querySelectorAll('.popover').forEach((p) => p.remove());
  const pop = h('<div class="popover menu-list" role="menu"></div>');
  for (const it of items) {
    const b = h(`<button class="menu-item ${it.danger ? 'danger' : ''}">${icon(it.icon || 'more', 18)}<span>${esc(it.label)}</span></button>`);
    b.addEventListener('click', () => { pop.remove(); it.onClick(); });
    pop.appendChild(b);
  }
  document.body.appendChild(pop);
  const r = anchor.getBoundingClientRect();
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  pop.style.left = `${Math.max(8, Math.min(window.innerWidth - pw - 8, r.right - pw))}px`;
  pop.style.top = `${r.bottom + ph + 8 > window.innerHeight ? Math.max(8, r.top - ph - 4) : r.bottom + 4}px`;
  const off = (e) => { if (!pop.contains(e.target)) { pop.remove(); document.removeEventListener('pointerdown', off, true); } };
  setTimeout(() => document.addEventListener('pointerdown', off, true), 0);
}

export async function pickFolder(title, excludeId = null) {
  const { folders } = await api('/api/folders/all');
  return new Promise((resolve) => {
    let result;
    const list = h('<div class="menu-list folder-pick"></div>');
    const add = (id, label) => {
      const b = h(`<button class="menu-item">${icon('folder')}<span>${esc(label)}</span></button>`);
      b.addEventListener('click', () => { result = id; m.close(); });
      list.appendChild(b);
    };
    add(null, 'Top level');
    for (const f of folders) {
      if (excludeId && f.id === excludeId) continue;
      add(f.id, f.path);
    }
    const m = openModal({ title, content: list, sheet: true, onClose: () => resolve(result) });
  });
}
