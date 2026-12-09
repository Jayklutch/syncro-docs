// Tag editor sheet, shared by the library and the viewer.
import { api, esc, toast } from './api.js';
import { openModal, h } from './ui.js';
import { icon } from './icons.js';

export async function editTags(doc) {
  let all = [];
  try { all = (await api('/api/tags')).tags.map((t) => t.name); } catch { /* suggestions are optional */ }
  let tags = [...doc.tags];
  let updated = null;

  const box = h(`<div class="tag-editor">
    <div class="chips current"></div>
    <form class="tag-add"><input class="input" placeholder="Add a tag, e.g. as-built, site-a" autocapitalize="none" autofocus><button class="btn" type="submit">Add</button></form>
    <div class="lbl">Existing tags</div>
    <div class="chips suggestions"></div>
  </div>`);
  const input = box.querySelector('input');

  const render = () => {
    box.querySelector('.current').innerHTML = tags.length
      ? tags.map((t) => `<button class="chip on" data-t="${esc(t)}">${esc(t)} ${icon('x', 14)}</button>`).join('')
      : '<span class="muted">No tags yet</span>';
    const q = input.value.trim().toLowerCase();
    const sugg = all.filter((t) => !tags.includes(t) && (!q || t.includes(q))).slice(0, 30);
    box.querySelector('.suggestions').innerHTML = sugg.map((t) => `<button class="chip" data-s="${esc(t)}">${icon('plus', 14)} ${esc(t)}</button>`).join('') || '<span class="muted">—</span>';
  };
  const add = (t) => {
    t = t.trim().toLowerCase().slice(0, 40);
    if (t && !tags.includes(t)) tags.push(t);
    input.value = '';
    render();
  };
  box.addEventListener('click', (e) => {
    const cur = e.target.closest('[data-t]');
    const sug = e.target.closest('[data-s]');
    if (cur) { tags = tags.filter((t) => t !== cur.dataset.t); render(); }
    if (sug) add(sug.dataset.s);
  });
  box.querySelector('form').addEventListener('submit', (e) => {
    e.preventDefault();
    input.value.split(',').forEach(add);
  });
  input.addEventListener('input', render);
  render();

  return new Promise((resolve) => {
    openModal({
      title: 'Tags', content: box, sheet: true,
      actions: [
        { label: 'Cancel' },
        {
          label: 'Save', kind: 'primary',
          onClick: async () => {
            if (input.value.trim()) input.value.split(',').forEach(add);
            try {
              updated = (await api(`/api/documents/${doc.id}/tags`, { method: 'PUT', body: { tags } })).document;
              toast('Tags saved');
            } catch (err) { toast(err.message, 'error'); return false; }
          },
        },
      ],
      onClose: () => resolve(updated),
    });
  });
}
