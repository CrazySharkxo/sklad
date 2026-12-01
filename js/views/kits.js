// Комплекти (специфікації): «1 виріб = N компонентів», видача списує все разом
import { api } from '../api.js';
import { esc, fmtQty, parseNum, round, toast, confirmDialog, compressImage, downloadXlsx, todayIso } from '../util.js';
import { state, go, reloadData, itemPicker, kitCapacity, componentCapacity, freeQty, hydratePhotos, thumb, ICON_PLUS, can, canOrder, applyKitOrder } from '../core.js';
import { sortable, commitOrder, afterDrag, orderHint, sortRow } from '../sortable.js';
import { printTable } from '../print.js';
import { postOrQueue } from '../outbox.js';

// режим «Порядок» діє лише на екрані комплектів: пішли з нього — вимкнувся
const ui = { order: false };
addEventListener('hashchange', () => { if (location.hash !== '#/kits') ui.order = false; });
const kitMeta = (k) => `${k.components.length} компонент(ів)${k.note ? ' · ' + esc(k.note) : ''}`;

export function viewKits(ctx) {
  // зміни від інших не перемальовують екран під пальцем — лише після відпускання
  if (afterDrag('kits', () => viewKits(ctx))) return;
  const kits = state.kits.filter((k) => !k.archived);
  // порядок комплектів міняє лише головний адміністратор
  if (!canOrder() || kits.length < 2) ui.order = false;
  if (ui.order) { viewKitsOrder(ctx, kits); return; }
  ctx.header({
    title: 'Комплекти',
    actions: `${canOrder() && kits.length > 1 ? '<button class="btn ghost sm" data-order>Порядок</button>' : ''}
      ${can('kits.edit') ? `<a class="btn primary sm" href="#/kit-edit/new">${ICON_PLUS}<span>Комплект</span></a>` : ''}`,
  });
  ctx.main.innerHTML = kits.length ? `<div class="list">${kits.map((k) => {
    const cap = kitCapacity(k);
    return `<a class="row" href="#/kit/${k.id}">
      ${thumb(k.photo_path)}
      <div class="row-main"><div class="row-title">${esc(k.name)}</div>
        <div class="row-meta">${kitMeta(k)}</div></div>
      <div class="row-qty${cap === 0 ? ' low' : ''}"><b>${cap}</b><small>можна видати</small></div>
    </a>`;
  }).join('')}</div>` : `<div class="empty-state">
      <p>Комплект — це виріб зі складових, напр. «Дрон 7"» = 4 мотори + 1 польотник + 1 камера…</p>
      <p>Видача комплекту одним рухом списує всі компоненти, а тут видно, скільки виробів можна зібрати із залишків.</p>
      ${can('kits.edit') ? '<p><a class="btn primary" href="#/kit-edit/new">Створити комплект</a></p>' : ''}</div>`;
  hydratePhotos(ctx.main);
  ctx.headerEl.querySelector('[data-order]')?.addEventListener('click', () => { ui.order = true; viewKits(ctx); });
}

// Режим «Порядок», як у «Залишках»: комплекти перетягуються за ручку або пересуваються
// стрілками (js/sortable.js). Порядок спільний для всіх і діє всюди, де комплекти показано
// списком; міняє його лише головний адміністратор; зберігається після кожного відпускання;
// дотик до рядка картку не відкриває.
function viewKitsOrder(ctx, kits) {
  ctx.header({ title: 'Комплекти — порядок', actions: '<button class="btn primary sm" data-done>Готово</button>' });
  ctx.main.innerHTML = `${orderHint()}
    <div id="list" class="list">${kits.map((k) => sortRow({ id: k.id, name: k.name, meta: kitMeta(k) })).join('')}</div>`;
  const listEl = ctx.main.querySelector('#list');
  const redraw = () => {
    if (!ctx.alive()) return;
    const y = window.scrollY;
    viewKits(ctx);
    window.scrollTo(0, y);
  };
  sortable(listEl, {
    cancel: redraw,
    drop: () => {
      const ids = [...listEl.querySelectorAll('[data-sort]')].map((r) => r.dataset.id);
      commitOrder(() => applyKitOrder(ids), () => api.setKitOrder(ids), redraw);
    },
  });
  ctx.headerEl.querySelector('[data-done]').addEventListener('click', () => { ui.order = false; viewKits(ctx); });
}

// «Скільки зібрати?» — останнє значення для кожного комплекту, доки програму не закрили
const planQty = new Map();

export function viewKit(ctx, id) {
  const kit = state.kits.find((k) => k.id === id);
  if (!kit) { ctx.notFound(); return; }
  ctx.header({ title: kit.name, back: '#/kits', actions: can('kits.edit')
    ? `<a class="btn ghost sm" href="#/kit-edit/new?from=${id}">Копіювати</a><a class="btn ghost sm" href="#/kit-edit/${id}">Редагувати</a>` : '' });
  const cap = kitCapacity(kit);            // з усього, що лежить на складі
  const capFree = kitCapacity(kit, true);  // без того, що зарезервовано під активні замовлення

  ctx.main.innerHTML = `
    ${kit.photo_path || kit.note ? `<div class="card item-card">${kit.photo_path ? `<div class="item-photo">${thumb(kit.photo_path, 'photo')}</div>` : ''}
      ${kit.note ? `<p class="note">${esc(kit.note)}</p>` : ''}</div>` : ''}
    <div class="card">
      <div class="kit-issue">
        <div>Із залишків можна видати: <b class="${cap ? 'pos' : 'neg'}">${cap}</b>${capFree !== cap
    ? ` <span class="muted" id="capfree">· з урахуванням резерву під замовлення: <b class="${capFree ? 'pos' : 'neg'}">${capFree}</b></span>` : ''}</div>
        <form id="issue" class="issue-form" autocomplete="off">
          <label class="plan-n"><span>Скільки зібрати?</span>
            <input name="n" inputmode="numeric" value="${esc(planQty.get(id) ?? '1')}" aria-label="Скільки комплектів"></label>
          ${can('ops.edit') ? `<input name="counterparty" placeholder="Кому / для чого">
          <button class="btn out">Видати комплекти</button>` : ''}
        </form>
      </div>
      <div class="plan-sum" id="plansum"></div>
      <table class="tbl plan-tbl" id="tbl"></table>
      <div class="form-actions plan-acts"><span class="muted small">«Вільно» — на складі мінус резерв під активні замовлення.</span><span class="grow"></span>
        <button type="button" class="btn ghost sm" data-short="print">Список нестачі</button>
        <button type="button" class="btn ghost sm" data-short="xls">Excel</button></div>
    </div>`;
  hydratePhotos(ctx.main);
  const tbl = ctx.main.querySelector('#tbl');
  const sum = ctx.main.querySelector('#plansum');
  const form = ctx.main.querySelector('#issue');

  // рядки плану на n комплектів: потреба, залишок, вільне, нестача (відносно вільного)
  const plan = (n) => kit.components.map((c) => {
    const it = state.byId.get(c.item_id);
    const need = round(c.qty * n);
    const have = it?.qty || 0;
    const free = Math.max(0, it ? freeQty(it) : 0);
    return { c, it, need, have, free, lack: Math.max(0, round(need - free)), neck: componentCapacity(c, true) === capFree };
  });
  const curN = () => Math.max(0, parseNum(form.n.value) || 0);
  const renderTable = () => {
    const n = curN();
    const rows = plan(n);
    const short = rows.filter((r) => r.lack > 0).length;
    // вузьке місце позначаємо, коли воно справді щось обмежує: компоненти вистачають по-різному
    const showNeck = rows.length > 1 && rows.some((r) => !r.neck);
    sum.className = `plan-sum ${short ? 'bad' : 'ok'}`;
    sum.textContent = !n ? '' : short
      ? `Вистачає на ${Math.min(capFree, Math.floor(n))} з ${fmtQty(n)} · не вистачає ${short} ${short === 1 ? 'позиції' : 'позицій'}`
      : `Вистачає на всі ${fmtQty(n)} з ${fmtQty(n)}`;
    tbl.innerHTML = `<thead><tr><th>Компонент</th><th>потрібно</th><th>на складі</th><th>вільно</th><th>не вистачає</th></tr></thead><tbody>
      ${rows.map((r) => `<tr class="${r.lack > 0 ? 'bad' : ''}" data-item="${r.c.item_id}">
          <td><a href="#/item/${r.c.item_id}">${esc(r.it?.name || '?')}</a>
            <small class="muted">на 1: ${fmtQty(r.c.qty)} ${esc(r.it?.unit || '')}</small>
            ${showNeck && r.neck ? '<small class="neck" title="Цей компонент обмежує, скільки комплектів можна зібрати">вузьке місце</small>' : ''}</td>
          <td class="num" data-c="need">${fmtQty(r.need)}</td><td class="num" data-c="have">${fmtQty(r.have)}</td>
          <td class="num" data-c="free">${fmtQty(r.free)}</td>
          <td class="num" data-c="lack">${r.lack > 0 ? `<b class="err-text">${fmtQty(r.lack)}</b>` : '—'}</td></tr>`).join('')}</tbody>`;
  };
  renderTable();
  form.n.addEventListener('input', () => { planQty.set(id, form.n.value); renderTable(); });
  ctx.main.querySelector('.plan-acts').addEventListener('click', (e) => {
    const how = e.target.closest('[data-short]')?.dataset.short;
    if (!how) return;
    const n = curN();
    const rows = plan(n).filter((r) => r.lack > 0);
    if (!rows.length) return toast(n ? `На ${fmtQty(n)} × «${kit.name}» усього вистачає` : 'Вкажіть, скільки зібрати', n ? 'ok' : 'err');
    const head = ['Назва', 'Код', 'Одиниця', 'Потрібно', 'На складі', 'Вільно', 'Не вистачає'];
    const data = rows.map((r) => [r.it?.name || '?', r.it?.code || '', r.it?.unit || '', r.need, r.have, r.free, r.lack]);
    const title = `Нестача: ${kit.name} × ${fmtQty(n)}`;
    if (how === 'xls') downloadXlsx(`нестача_комплект_${todayIso()}.xlsx`, [{ name: 'Нестача', rows: [[title], head, ...data], widths: [36, 16, 9, 10, 10, 10, 12] }]);
    else printTable({ title, note: '«Вільно» — на складі мінус резерв під активні замовлення; «не вистачає» — відносно вільного.', head, rows: data, num: [3, 4, 5, 6] });
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!can('ops.edit')) return;
    const n = parseNum(form.n.value);
    if (!(n > 0)) return toast('Вкажіть кількість комплектів', 'err');
    if (!await confirmDialog(`Видати ${fmtQty(n)} × «${kit.name}»? Буде списано всі компоненти.`, { ok: 'Видати' })) return;
    const btn = form.querySelector('button');
    btn.disabled = true;
    try {
      const r = await postOrQueue({ type: 'kit_out', kit_id: id, kit_qty: n, counterparty: form.counterparty.value.trim() });
      if (r.queued) toast('Немає інтернету — збережено на пристрої, відправиться з появою мережі', 'ok', 6000);
      else { await reloadData(); toast('Комплекти видано'); }
      viewKit(ctx, id);
    } catch (err) {
      toast(err.message, 'err', 6000);
      btn.disabled = false;
    }
  });
}

export function viewKitEdit(ctx, id, query) {
  const isNew = id === 'new';
  // копія: #/kit-edit/new?from=<id> — форма нового комплекту, заповнена з оригіналу; до «Зберегти» нічого не пишеться.
  // Фото не переноситься: файл у сховищі належить одному комплекту, і заміна/видалення фото в одному прибрала б його в іншого.
  const src = isNew ? state.kits.find((k) => k.id === query?.get('from')) : null;
  const kit = !isNew ? state.kits.find((k) => k.id === id)
    : src ? { name: `${src.name} (копія)`, note: src.note, photo_path: null, components: src.components }
      : { name: '', note: '', photo_path: null, components: [] };
  if (!kit) { ctx.notFound(); return; }
  const backHash = !isNew ? `#/kit/${id}` : src ? `#/kit/${src.id}` : '#/kits';
  ctx.header({ title: isNew ? 'Новий комплект' : 'Редагування комплекту', back: backHash });
  const comps = kit.components.map((c) => ({ item_id: c.item_id, qty: fmtQty(c.qty) }));
  let newPhoto = null;
  let photoPath = kit.photo_path;

  ctx.main.innerHTML = `
    <form class="form card" id="f" autocomplete="off">
      ${src ? `<p class="muted small" id="copy-of">копія з „${esc(src.name)}“</p>` : ''}
      <label class="field"><span>Назва комплекту *</span><input name="name" required value="${esc(kit.name)}" placeholder='Напр. Дрон 7" у зборі'></label>
      <label class="field"><span>Примітка</span><input name="note" value="${esc(kit.note)}"></label>
      <div class="photo-edit">
        <div class="photo-box" id="pbox">${thumb(photoPath, 'photo')}</div>
        <div class="photo-btns"><label class="btn ghost sm">Фото<input type="file" accept="image/*" hidden id="pin"></label>
          ${src?.photo_path ? '<span class="muted small" id="copy-photo">Фото не копіюється — додайте своє за потреби</span>' : ''}</div>
      </div>
      <h3>Склад (на 1 комплект)</h3>
      <div id="picker"></div>
      <div id="lines" class="lines"></div>
      ${!isNew ? `<label class="check"><input type="checkbox" name="archived" ${kit.archived ? 'checked' : ''}> В архіві</label>` : ''}
      <div class="form-actions">
        ${!isNew && can('kits.delete') ? '<button type="button" class="btn danger ghost" id="del">Видалити</button>' : ''}
        <span class="grow"></span>
        <a class="btn ghost" href="${backHash}">Скасувати</a>
        <button class="btn primary" id="save">Зберегти</button>
      </div>
    </form>`;
  hydratePhotos(ctx.main);
  const f = ctx.main.querySelector('#f');
  const linesEl = ctx.main.querySelector('#lines');
  const render = (focus = -1) => {
    linesEl.innerHTML = comps.length ? comps.map((c, n) => {
      const it = state.byId.get(c.item_id);
      return `<div class="line" data-n="${n}"><div class="line-name"><b>${esc(it?.name || '?')}</b></div>
        <input class="qty" inputmode="decimal" value="${esc(c.qty)}" placeholder="к-сть"><span class="unit">${esc(it?.unit || '')}</span>
        <button type="button" class="icon-btn" data-rm aria-label="Прибрати">✕</button></div>`;
    }).join('') : '<div class="muted pad center">Додайте компоненти</div>';
    if (focus >= 0) linesEl.querySelectorAll('.qty')[focus]?.focus();
  };
  render();
  itemPicker(ctx.main.querySelector('#picker'), (item) => {
    const i = comps.findIndex((c) => c.item_id === item.id);
    if (i >= 0) return render(i);
    comps.push({ item_id: item.id, qty: '1' });
    render(comps.length - 1);
  }, { placeholder: 'Додати компонент…', showQty: false });
  if (src) { f.name.focus(); f.name.select(); }
  linesEl.addEventListener('input', (e) => { if (e.target.classList.contains('qty')) comps[+e.target.closest('.line').dataset.n].qty = e.target.value; });
  linesEl.addEventListener('click', (e) => { if (e.target.closest('[data-rm]')) { comps.splice(+e.target.closest('.line').dataset.n, 1); render(); } });
  ctx.main.querySelector('#pin').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    newPhoto = await compressImage(file);
    ctx.main.querySelector('#pbox').innerHTML = `<img class="photo" src="${URL.createObjectURL(newPhoto)}" alt="">`;
  });

  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const out = [];
    for (const c of comps) {
      const q = parseNum(c.qty);
      if (!(q > 0)) return toast(`Кількість для «${state.byId.get(c.item_id)?.name}» має бути більше 0`, 'err');
      out.push({ item_id: c.item_id, qty: q });
    }
    if (!out.length) return toast('Додайте хоча б один компонент', 'err');
    const btn = f.querySelector('#save');
    btn.disabled = true;
    try {
      if (newPhoto) photoPath = await api.uploadPhoto(newPhoto);
      const saved = await api.saveKit({ id: isNew ? undefined : id, name: f.name.value, note: f.note.value, photo_path: photoPath, archived: !isNew && f.archived.checked }, out);
      if (kit.photo_path && kit.photo_path !== photoPath) api.removePhoto(kit.photo_path);
      await reloadData();
      toast('Комплект збережено');
      go(`#/kit/${saved}`);
    } catch (err) { toast(err.message, 'err'); btn.disabled = false; }
  });
  ctx.main.querySelector('#del')?.addEventListener('click', async () => {
    if (!await confirmDialog(`Видалити комплект «${kit.name}»? Компоненти на складі не зміняться.`, { ok: 'Видалити', danger: true })) return;
    try {
      await api.deleteKit(id);
      await reloadData();
      go('#/kits');
    } catch (err) { toast(err.message, 'err'); }
  });
}
