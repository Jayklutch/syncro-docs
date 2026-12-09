// "Export PDF with markups" dialog — download a flattened copy, or save one into the library.
import { api, esc, toast } from './api.js';
import { h, openModal } from './ui.js';

export const canExport = (doc) => ['application/pdf', 'image/jpeg', 'image/png'].includes(doc.mime);

export function exportDialog(doc, { onSaved } = {}) {
  const base = doc.name.replace(/\.(pdf|jpe?g|png)$/i, '');
  const form = h(`<form class="export-form">
    <p class="muted small">Creates a PDF with every markup drawn permanently onto the pages — ready for as-builts and commissioning packs. The original file isn't changed.</p>
    <label class="check"><input type="checkbox" name="footer" checked> Add a footer with who exported it and when</label>
    <label class="check"><input type="checkbox" name="comments"> Include comments (numbered pins + a comments page at the end)</label>
    <div class="lbl">Then</div>
    <div class="seg row">
      <button type="button" class="on" data-mode="save">Save copy to library</button>
      <button type="button" data-mode="download">Download</button>
    </div>
    <div class="save-opts">
      <label class="lbl">Name</label>
      <input class="input" name="name" value="${esc(`${base} (as-built)`)}">
      <label class="lbl">Tags to add</label>
      <input class="input" name="tags" value="as-built" placeholder="e.g. as-built, commissioning" autocapitalize="none">
      <p class="muted small">Saved in the same folder, with the original's tags plus these.</p>
    </div>
  </form>`);
  let mode = 'save';
  form.querySelector('.seg').addEventListener('click', (e) => {
    const b = e.target.closest('[data-mode]');
    if (!b) return;
    mode = b.dataset.mode;
    form.querySelectorAll('[data-mode]').forEach((x) => x.classList.toggle('on', x === b));
    form.querySelector('.save-opts').hidden = mode !== 'save';
    m.el.querySelector('.btn.primary').textContent = mode === 'save' ? 'Save copy' : 'Download PDF';
  });
  form.addEventListener('submit', (e) => e.preventDefault());

  const m = openModal({
    title: 'Export PDF with markups', content: form,
    actions: [
      { label: 'Cancel' },
      {
        label: 'Save copy', kind: 'primary',
        onClick: async () => {
          const comments = form.comments.checked, footer = form.footer.checked;
          if (mode === 'download') {
            const q = new URLSearchParams({ comments: comments ? '1' : '0', footer: footer ? '1' : '0' });
            // Fetch as a blob so a failure shows as a message rather than a broken download.
            toast('Building PDF…');
            let res;
            try { res = await fetch(`/api/documents/${doc.id}/export?${q}`, { credentials: 'same-origin' }); } catch {
              toast('Network problem — check your connection', 'error'); return false;
            }
            if (!res.ok) {
              const data = await res.json().catch(() => ({}));
              toast(data.error || 'Export failed', 'error');
              return false;
            }
            const url = URL.createObjectURL(await res.blob());
            const a = document.createElement('a');
            a.href = url;
            a.download = `${base} (marked up).pdf`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 60000);
            toast('PDF downloaded');
            return;
          }
          const tags = form.tags.value.split(',').map((t) => t.trim()).filter(Boolean);
          try {
            toast('Building PDF…');
            const r = await api(`/api/documents/${doc.id}/export`, { method: 'POST', body: { comments, footer, name: form.name.value, tags } });
            toast(`Saved “${r.document.name}”`);
            onSaved?.(r.document);
          } catch (err) { toast(err.message, 'error'); return false; }
        },
      },
    ],
  });
}
