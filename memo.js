// Памятка наладчика (memo.json): пункты с галочками отдельно для фрезера и токарки.
// Опирается на app.js (openProgram) и learn.js (el, load, store).

let memo = null;
let memoMode = 'mill';
const memoMarks = load('cnc.memo', { mill: {}, lathe: {} });

function renderMemo() {
  if (!memo) return;
  document.querySelectorAll('#memo-mode button').forEach(b => b.classList.toggle('active', b.dataset.memo === memoMode));
  const marks = memoMarks[memoMode];
  const box = document.getElementById('memo-list');
  box.textContent = '';
  let total = 0, checked = 0;
  memo[memoMode].forEach((sec, si) => {
    const card = el('div', 'card memo');
    card.append(el('h3', '', sec.title));
    sec.items.forEach((text, ii) => {
      const key = si + ':' + ii;
      total++;
      if (marks[key]) checked++;
      const row = el('label', 'memo-item' + (marks[key] ? ' done' : ''));
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = !!marks[key];
      cb.addEventListener('change', () => {
        if (cb.checked) marks[key] = true; else delete marks[key];
        store('cnc.memo', memoMarks);
        renderMemo();
      });
      row.append(cb, el('span', '', text));
      card.append(row);
    });
    if (sec.code) {
      if (sec.codeNote) card.append(el('p', 'muted small', sec.codeNote));
      const src = sec.code.join('\n');
      card.append(el('pre', '', src));
      const b = el('button', 'ghost wide', 'Открыть в редакторе');
      b.addEventListener('click', () => openProgram({ mode: memoMode, code: src }));
      card.append(b);
    }
    box.append(card);
  });
  document.getElementById('memo-progress').textContent = `Отмечено ${checked} из ${total}`;
  if (total && checked === total) emit('memoDone', memoMode);
}

document.querySelectorAll('#memo-mode button').forEach(b => b.addEventListener('click', () => {
  memoMode = b.dataset.memo;
  renderMemo();
}));
document.getElementById('memo-reset').addEventListener('click', () => {
  if (!confirm('Снять все галочки в этой памятке?')) return;
  memoMarks[memoMode] = {};
  store('cnc.memo', memoMarks);
  renderMemo();
});

fetch('memo.json')
  .then(r => r.json())
  .then(m => { memo = m; renderMemo(); })
  .catch(() => { document.getElementById('memo-list').textContent = 'Не удалось загрузить памятку'; });
