// Разбор и проверка программы Fanuc.
// mode 'mill':  фрезерный, плоскость G17. Рисунок: X вправо, Y вверх.
//               Циклы G81, G82, G83, G73, G84, G74, G85, G86 (только G90), отмена G80, возврат G98/G99.
// mode 'lathe': токарный (G-коды системы A), X в диаметре, U/W приращения. Рисунок: Z вправо, X (радиус) вверх,
//               G02 на рисунке идёт по часовой (резец сзади, как в учебниках).
//               Циклы G71 (тип I, два кадра), G70, G76 (два кадра), G90, G92, G94 (без конуса).
// Подпрограммы: M98 P.. (O-номер в том же тексте после M30), возврат M99.
// Фрезер, базы: G54-G59, G54.1 P1-P48, G52, запись G10 L2/L20. Корректоры: G43/G49 (H), G41/G42/G40 (D), G10 L10-L13.
//   Рисунок в системе первой базы, с которой начато движение: детали в разных базах видны на своих местах.
//   При G41/G42 рисуется путь центра фрезы, а контур из программы отдаётся отдельно (contour).
// opts: таблица станка { work: { G54: [x, y, z], 'G54.1 P1': [...] }, ext: [x, y, z], tools: { 1: { h, hw, d, dw } } }.
//   Без таблицы базы и корректоры считаются нулевыми и проверки "пустой корректор" не делаются.
// X10 без точки рисуется как 10 мм, но считается ошибкой (на станках пользователя точка обязательна).
// Возвращает { moves, issues }:
//   moves:  { type: 'rapid' | 'feed' | 'arc', pts: [[h, v, z], ...], line }  h, v: координаты на рисунке
//   issues: { line, level: 'error' | 'warn', msg }

const OK_G_MILL = new Set([17, 21, 40, 41, 42, 43, 49, 54, 55, 56, 57, 58, 59, 94, 95]);
const OK_G_LATHE = new Set([18, 21, 40, 41, 42, 54, 55, 56, 57, 58, 59, 80, 97, 98, 99]);
const ADDRESSES = 'XYZUWIJKRFSTHDPQNOL';
const num = n => String(+n.toFixed(3));
const pad2 = n => String(n).padStart(2, '0');
const TOOL_SLOTS = 80;   // гнёзд в магазине инструмента фрезера (как на станке пользователя)

// Таблица станка по умолчанию: G54, G54.1 P1 и шесть инструментов (H длина, D радиус). Остальные базы нулевые.
const DEFAULT_MACHINE = {
  work: { G54: [-400, -200, -350], 'G54.1 P1': [-400, -200, -350] },   // основной способ у пользователя: G54.1 P01-P48
  ext: [0, 0, 0],
  tools: {
    1: { h: 125.5, hw: 0, d: 5, dw: 0 },
    2: { h: 98.2, hw: 0, d: 4, dw: 0 },
    3: { h: 110.4, hw: 0, d: 3, dw: 0 },
    4: { h: 87.3, hw: 0, d: 6, dw: 0 },
    5: { h: 142, hw: 0, d: 8, dw: 0 },
    6: { h: 105.6, hw: 0, d: 2.5, dw: 0 },
  },
};

function runProgram(text, mode, opts) {
  const L = mode === 'lathe';
  const POINT = L ? 'XZUWIKR' : 'XYZIJKR';      // буквы, где нужна десятичная точка
  const moves = [], issues = [];
  const seen = new Set(), onceKeys = new Set();
  const add = (level, line, msg, onceKey) => {
    if (onceKey) { if (onceKeys.has(onceKey)) return; onceKeys.add(onceKey); }
    // Кадры контура G71 выполняются дважды (G71 и G70): одно и то же замечание не повторяем
    const k = line + '|' + msg;
    if (seen.has(k)) return;
    seen.add(k);
    issues.push({ line, level, msg });
  };
  const err = (line, msg, k) => add('error', line, msg, k);
  const warn = (line, msg, k) => add('warn', line, msg, k);

  // 1. Текст в кадры: { line, w: буква -> число, g: [...], m: [...], nodot: буквы без десятичной точки }
  const blocks = [];
  const lines = text.toUpperCase().split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = i + 1;
    const noComments = lines[i].replace(/\([^)]*\)/g, '');
    for (const raw of noComments.split(';')) {
      const blk = raw.replace(/^\s*\//, '').trim();
      if (!blk || blk === '%') continue;
      const b = { line, w: {}, g: [], m: [], nodot: new Set() };
      const rest = blk.replace(/([A-Z])\s*([+-]?(?:\d+\.?\d*|\.\d+))/g, (m, l, v) => {
        const n = parseFloat(v);
        if (!v.includes('.')) b.nodot.add(l);
        // Размер без точки: на стойке без "калькуляторного" ввода X10 это 0.010 мм
        if (POINT.includes(l) && !v.includes('.') && n !== 0)
          err(line, l + v + ' без точки: станок может понять это как ' + l + num(n / 1000) + '. Пиши ' + l + v + '.');
        if (l === 'G') b.g.push(n);
        else if (l === 'M') b.m.push(n);
        else if (ADDRESSES.includes(l)) {
          if (l in b.w) err(line, 'Два ' + l + ' в одном кадре');
          b.w[l] = n;
        } else err(line, 'Неизвестная буква ' + l);
        return '';
      }).trim();
      if (rest) { err(line, 'Не могу прочитать: "' + rest + '"'); continue; }
      blocks.push(b);
    }
  }

  // 2. Выполнение
  // x, y: положение на рисунке (фрезер: X, Y; токарка: Z, радиус). z: только фрезер, 100 = "где-то высоко"
  const st = { x: 0, y: 0, z: L ? 0 : 100, motion: 0, abs: true, f: null, s: null, spindle: false, clamp: false,
               placed: false, ended: false, cycle: null, ret: 98, g71: null,
               lc: null, css: false, callSub: null, retSub: false,
               // Базы и корректоры (фрезер). base: смещение базы, с которой начато движение
               work: JSON.parse(JSON.stringify((opts && opts.work) || {})), ext: ((opts && opts.ext) || [0, 0, 0]).slice(),
               tools: JSON.parse(JSON.stringify((opts && opts.tools) || {})), wk: 'G54', local: [0, 0, 0], base: null,
               hNum: null, dNum: null, tool: null, nextT: null, needG43: false, rc: null, rcPend: null, rcEnd: false };
  const known = !!(opts && opts.work);   // есть таблица станка: можно проверять пустые базы и корректоры
  const toolVal = (n, key) => ((st.tools[n] || {})[key] || 0) + ((st.tools[n] || {})[key + 'w'] || 0);
  // Сдвиг текущей базы относительно первой: на сколько сместить координаты программы на рисунке
  const shift = () => {
    const o = st.work[st.wk] || [0, 0, 0];
    const v = [0, 1, 2].map(k => (o[k] || 0) + (st.ext[k] || 0) + st.local[k]);
    if (!st.base) st.base = v;
    return v.map((x, k) => x - st.base[k]);
  };
  const wkCheck = line => {
    const o = st.work[st.wk];
    const empty = known && (!o || o.every(x => !x));
    if (empty) warn(line, 'База ' + st.wk + ' в таблице не задана (все нули): станок поедет от нуля станка. Задай её в OFS или строкой G10', 'wk' + st.wk);
    return empty;
  };
  let sink = moves;   // куда складываются ходы (при чтении контура G71: во временный список)
  const P = (type, a, b, line) => sink.push({ type, pts: [a, b], line });
  const cutChecks = line => {
    if (st.f === null) err(line, 'Не задана подача F', 'noF');
    if (!st.spindle) warn(line, 'Резание при выключенном шпинделе (нет M03)', 'noSpindle');
    if (st.needG43) warn(line, 'Резание без G43 после смены на T' + pad2(st.tool) + ': длина инструмента не учтена', 'noG43:' + st.tool);
  };

  // G10: запись баз и корректоров из программы (в G90 значение ставится, в G91 прибавляется)
  function doG10(b) {
    const { line, w } = b;
    if (!('P' in w)) return void err(line, 'В G10 нужен P (номер базы или корректора)');
    if (L) return;   // токарный G10 P.. X.. Z.. R..: принимаем, на рисунок не влияет
    const l = w.L, p = w.P, axes = ['X', 'Y', 'Z'];
    if (l === undefined) return void err(line, 'В G10 нужен L: L2 база G54-G59, L20 база G54.1, L10-L13 корректоры');
    if (l === 2 || l === 20) {
      let key = null;
      if (l === 2) {
        if (!(Number.isInteger(p) && p >= 0 && p <= 6)) return void err(line, 'G10 L2: P от 0 до 6 (P1 это G54, P6 это G59, P0 общий сдвиг)');
        if (p) key = 'G' + (53 + p);
      } else {
        if (!(Number.isInteger(p) && p >= 1 && p <= 48)) return void err(line, 'G10 L20: P от 1 до 48 (база G54.1 P1..P48)');
        key = 'G54.1 P' + p;
      }
      if (!axes.some(a => a in w)) return void warn(line, 'G10 без X, Y или Z ничего не записывает');
      const cur = (key ? st.work[key] || [0, 0, 0] : st.ext).slice();
      axes.forEach((a, k) => { if (a in w) cur[k] = st.abs ? w[a] : (cur[k] || 0) + w[a]; });
      if (key) st.work[key] = cur; else st.ext = cur;
      return;
    }
    if (l >= 10 && l <= 13) {
      if (!(Number.isInteger(p) && p >= 1)) return void err(line, 'G10 L' + l + ': P это номер корректора, от 1');
      if (!('R' in w)) return void err(line, 'G10 L' + l + ': нужно значение R');
      const key = ['h', 'hw', 'd', 'dw'][l - 10];
      const t = st.tools[p] = Object.assign({ h: 0, hw: 0, d: 0, dw: 0 }, st.tools[p]);
      t[key] = st.abs ? w.R : t[key] + w.R;
      return;
    }
    err(line, 'G10 L' + l + ' тренажёр не знает. Есть L2, L20, L10, L11, L12, L13');
  }

  // Кадры контура по номерам N: P начало, Q конец
  const findRange = (b, i, mustBeAfter) => {
    const ip = blocks.findIndex(x => x.w.N === b.w.P), iq = blocks.findIndex(x => x.w.N === b.w.Q);
    if (ip < 0) { err(b.line, 'Не найден кадр N' + b.w.P + ' (начало контура, P)'); return null; }
    if (iq < 0) { err(b.line, 'Не найден кадр N' + b.w.Q + ' (конец контура, Q)'); return null; }
    if (iq < ip) { err(b.line, 'Кадр Q стоит раньше кадра P'); return null; }
    if (mustBeAfter ? ip <= i : (ip <= i && i <= iq)) { err(b.line, 'Контур P..Q должен стоять ' + (mustBeAfter ? 'после кадра G71' : 'отдельно от кадра G70')); return null; }
    return [ip, iq];
  };

  // G71: черновые проходы вдоль Z до контура, потом проход по контуру с припуском
  function doG71(b, i) {
    const { line, w } = b;
    if (!('P' in w && 'Q' in w)) {   // первый кадр: глубина прохода и отвод
      if (!(w.U > 0)) err(line, 'В первом кадре G71 нужна глубина прохода U больше нуля');
      else st.g71 = { d: w.U, e: w.R || 0 };
      return;
    }
    if (!st.g71) { err(line, 'Перед G71 P.. Q.. нужен кадр G71 U.. R.. (глубина прохода и отвод)'); return; }
    const range = findRange(b, i, true);
    if (!range) return;
    const [ip, iq] = range;
    if (!st.placed) { err(line, 'Перед G71 подведи инструмент в начальную точку (G00 X.. Z..)'); return iq; }
    cutChecks(line);
    const zs = st.x, rs = st.y;

    // Читаем контур: выполняем кадры P..Q "в сторону"
    const tmp = [], saved = sink;
    sink = tmp;
    for (let k = ip; k <= iq; k++) exec(blocks[k], k);
    sink = saved;
    st.x = zs; st.y = rs;
    const du = (w.U || 0) / 2, dw = w.W || 0;   // припуски: по X (в диаметре) и по Z
    const pts = [];
    for (const m of tmp) for (const p of m.pts) {
      const q = [p[0] + dw, p[1] + du];
      const last = pts[pts.length - 1];
      if (!last || last[0] !== q[0] || last[1] !== q[1]) pts.push(q);
    }
    pts.shift();   // первая точка это сама начальная точка цикла
    if (pts.length < 2) { err(line, 'Контур P..Q пустой'); return iq; }
    const r0 = pts[0][1], dir = Math.sign(r0 - rs);   // -1: наружная обработка, +1: расточка
    if (!dir) { err(line, 'Начальная точка G71 должна быть в стороне от начала контура по X'); return iq; }
    for (let k = 1; k < pts.length; k++)
      if ((pts[k][1] - pts[k - 1][1]) * dir > 1e-9) {
        err(line, 'Контур в G71 должен идти по X только в одну сторону (карманы не поддерживаются)');
        return iq;
      }

    const { d, e } = st.g71;
    const p3 = p => [p[0], p[1], 0];
    let cur = [zs, rs];
    for (let r = rs + dir * d; (r - r0) * dir < -1e-9; r += dir * d) {
      // Где проход на радиусе r упирается в контур
      let zEnd = pts[pts.length - 1][0];
      for (let k = 1; k < pts.length; k++) {
        const [za, ra] = pts[k - 1], [zb, rb] = pts[k];
        if (ra !== rb && (ra - r) * (rb - r) <= 0) { zEnd = za + (zb - za) * (r - ra) / (rb - ra); break; }
      }
      const out = [zEnd + e, r - dir * e];   // отвод от детали под 45 градусов
      P('rapid', p3(cur), [zs, r, 0], line);
      P('feed', [zs, r, 0], [zEnd, r, 0], line);
      P('rapid', [zEnd, r, 0], p3(out), line);
      cur = [zs, out[1]];
      P('rapid', p3(out), p3(cur), line);
    }
    P('rapid', p3(cur), p3(pts[0]), line);
    sink.push({ type: 'feed', pts: pts.map(p3), line });
    P('rapid', p3(pts[pts.length - 1]), [zs, rs, 0], line);
    return iq;   // дальше программа идёт с кадра после Q
  }

  // G70: чистовой проход по кадрам P..Q и возврат в начальную точку
  function doG70(b, i) {
    const range = findRange(b, i, false);
    if (!range) return;
    if (!st.placed) { err(b.line, 'Перед G70 подведи инструмент в начальную точку (G00 X.. Z..)'); return; }
    const zs = st.x, rs = st.y;
    for (let k = range[0]; k <= range[1]; k++) exec(blocks[k], k);
    P('rapid', [st.x, st.y, 0], [zs, rs, 0], b.line);
    st.x = zs; st.y = rs;
  }

  // Одно отверстие циклом сверления в точке кадра
  function drill(b) {
    const { line, w } = b, c = st.cycle, s = shift();
    const tx = 'X' in w ? w.X + s[0] : st.x, ty = 'Y' in w ? w.Y + s[1] : st.y;
    cutChecks(line);
    wkCheck(line);
    if (st.placed && (tx !== st.x || ty !== st.y)) P('rapid', [st.x, st.y, st.z], [tx, ty, st.z], line);
    if (st.z !== c.r) P('rapid', [tx, ty, st.z], [tx, ty, c.r], line);
    if (c.r - s[2] < 0) warn(line, 'Плоскость R ниже Z0: быстрый ход в материал');
    let top = c.r;
    if (c.q) {
      // С выводом сверла: G83 выходит на R после каждого шага, G73 только ломает стружку
      for (let dpt = c.r - c.q; dpt > c.z + 1e-9; dpt -= c.q) {
        P('feed', [tx, ty, top], [tx, ty, dpt], line);
        if (c.type === 83) { P('rapid', [tx, ty, dpt], [tx, ty, c.r], line); P('rapid', [tx, ty, c.r], [tx, ty, dpt], line); }
        top = dpt;
      }
    }
    P('feed', [tx, ty, top], [tx, ty, c.z], line);
    const back = st.ret === 99 ? c.r : Math.max(c.init, c.r);   // G99: на R, G98: на исходную высоту
    if (c.type === 84 || c.type === 74 || c.type === 85) {
      // Метчик и развёртка выходят на рабочей подаче
      P('feed', [tx, ty, c.z], [tx, ty, c.r], line);
      if (back > c.r) P('rapid', [tx, ty, c.r], [tx, ty, back], line);
    } else P('rapid', [tx, ty, c.z], [tx, ty, back], line);
    st.x = tx; st.y = ty; st.z = back; st.placed = true;
  }

  // G90, G92 (вдоль Z) и G94 (по торцу): один проход "коробочкой" с возвратом в начальную точку
  function box(b) {
    const { line, w } = b, c = st.lc;
    if (!st.placed) { err(line, 'Перед циклом G' + c.type + ' подведи инструмент в начальную точку'); return; }
    if ('R' in w && w.R !== 0) { err(line, 'Конус (R) в цикле G' + c.type + ' пока не поддерживается'); return; }
    cutChecks(line);
    if (c.type === 92 && st.css) warn(line, 'Резьбу режут на постоянных оборотах (G97), а не на G96');
    const zs = st.x, rs = st.y;
    const tz = c.z = 'Z' in w ? w.Z : 'W' in w ? zs + w.W : c.z;
    const tr = c.r = 'X' in w ? w.X / 2 : 'U' in w ? rs + w.U / 2 : c.r;
    if (c.type === 94) {
      P('rapid', [zs, rs, 0], [tz, rs, 0], line);
      P('feed', [tz, rs, 0], [tz, tr, 0], line);
      P('feed', [tz, tr, 0], [zs, tr, 0], line);
      P('rapid', [zs, tr, 0], [zs, rs, 0], line);
    } else {
      P('rapid', [zs, rs, 0], [zs, tr, 0], line);
      P('feed', [zs, tr, 0], [tz, tr, 0], line);
      P(c.type === 92 ? 'rapid' : 'feed', [tz, tr, 0], [tz, rs, 0], line);   // резьба: выход на быстром
      P('rapid', [tz, rs, 0], [zs, rs, 0], line);
    }
  }

  // G76: резьба за несколько проходов. Глубина n-го прохода = Q * корень из n, пока не наберётся высота P
  function doG76(b) {
    const { line, w } = b;
    if (!('X' in w || 'U' in w) || !('Z' in w || 'W' in w)) return;   // первый кадр: только настройки
    if (!st.placed) { err(line, 'Перед G76 подведи инструмент в начальную точку (G00 X.. Z..)'); return; }
    const zs = st.x, rs = st.y;
    const tz = 'Z' in w ? w.Z : zs + w.W, rx = 'X' in w ? w.X / 2 : rs + w.U / 2;
    const k = b.nodot.has('P') ? w.P / 1000 : w.P, dq = b.nodot.has('Q') ? w.Q / 1000 : w.Q;   // без точки: микроны
    if (!(k > 0)) { err(line, 'В G76 нужна высота резьбы P (в микронах, например P1534)'); return; }
    if (!(dq > 0)) { err(line, 'В G76 нужна глубина первого прохода Q (в микронах, например Q400)'); return; }
    if (!('F' in w)) { err(line, 'В G76 нужен шаг резьбы F'); return; }
    if ('R' in w && w.R !== 0) { err(line, 'Конусная резьба (R) в G76 пока не поддерживается'); return; }
    const dir = Math.sign(rs - rx);   // +1 наружная резьба, -1 внутренняя
    if (!dir) { err(line, 'Начальная точка G76 должна быть в стороне от резьбы по X'); return; }
    cutChecks(line);
    if (st.css) warn(line, 'Резьбу режут на постоянных оборотах (G97), а не на G96');
    if (k / w.F < 0.5 || k / w.F > 0.7) warn(line, 'Высота резьбы P' + num(k) + ' не похожа на шаг F' + num(w.F) + ' (для метрической около 0.61 шага)');
    for (let n = 1; n <= 500; n++) {
      const dn = Math.min(k, dq * Math.sqrt(n));
      const r = rx + dir * (k - dn);
      P('rapid', [zs, rs, 0], [zs, r, 0], line);
      P('feed', [zs, r, 0], [tz, r, 0], line);
      P('rapid', [tz, r, 0], [tz, rs, 0], line);
      P('rapid', [tz, rs, 0], [zs, rs, 0], line);
      if (dn >= k - 1e-9) break;
    }
  }

  let depth = 0;
  // Выполняет кадр. Возвращает номер кадра, после которого продолжать (только G71), иначе undefined
  function exec(b, i) {
    if (depth > 4) return;
    depth++;
    try { return execBlock(b, i); } finally { depth--; }
  }

  function execBlock(b, i) {
    const { line, w } = b;
    let motionInBlock = null, skipMove = false, g50 = false, g96 = false, g70 = false, g71 = false, g76 = false, cyc = null, lcyc = null;
    let g10 = false, g52 = false, g541 = false, g43 = false, rcCmd = null;
    const setMotion = v => {
      if (motionInBlock !== null) err(line, 'Два G-кода движения в одном кадре');
      motionInBlock = v; st.motion = v;
      st.cycle = null; st.lc = null;   // G00..G03 отменяют цикл
    };
    for (const v of b.g) {
      if (v === 0 || v === 1 || v === 2 || v === 3) setMotion(v);
      else if (v === 28 || v === 4 || v === 53) skipMove = true;
      else if (v === 20) err(line, 'Дюймы (G20) не поддерживаются');
      else if (L) {
        if (v === 32) setMotion(1);                         // резьба одним проходом: рисуем как G01
        else if (v === 50) { g50 = true; skipMove = true; }
        else if (v === 96) { g96 = true; st.css = true; }
        else if (v === 97) st.css = false;
        else if (v === 71) g71 = true;
        else if (v === 70) g70 = true;
        else if (v === 76) g76 = true;
        else if (v === 90 || v === 92 || v === 94) lcyc = v;
        else if (v === 10) { g10 = true; skipMove = true; }
        else if (v >= 72 && v <= 75) { err(line, 'Цикл G' + v + ' пока не поддерживается'); skipMove = true; }
        else if (v === 17 || v === 19) err(line, 'На токарном плоскость G18, G' + v + ' не подходит');
        else if (!OK_G_LATHE.has(v)) err(line, 'Неизвестный код G' + v);
      } else {
        if (v >= 54 && v <= 59 && Number.isInteger(v)) st.wk = 'G' + v;
        else if (v === 54.1) g541 = true;
        else if (v === 10) { g10 = true; skipMove = true; }
        else if (v === 52) { g52 = true; skipMove = true; }
        else if (v === 43 || v === 44) g43 = true;
        else if (v === 49) st.needG43 = st.tool !== null;   // после отмены длины резать можно только снова с G43
        else if (v === 40 || v === 41 || v === 42) rcCmd = v;
        else if (v === 90) st.abs = true;
        else if (v === 91) st.abs = false;
        else if ([81, 82, 83, 73, 84, 74, 85, 86].includes(v)) cyc = v;
        else if (v === 80) st.cycle = null;
        else if (v === 98 || v === 99) st.ret = v;
        else if (v === 76 || (v >= 87 && v <= 89)) { err(line, 'Цикл G' + v + ' пока не поддерживается'); skipMove = true; }
        else if (v === 18 || v === 19) err(line, 'Плоскость G' + v + ' пока не поддерживается, только G17');
        else if (!OK_G_MILL.has(v)) err(line, 'Неизвестный код G' + v);
      }
    }

    if ('F' in w) { if (w.F <= 0) err(line, 'Подача F должна быть больше нуля'); else st.f = w.F; }
    if ('S' in w) { if (g50) st.clamp = true; else st.s = w.S; }   // G50 S...: ограничение оборотов
    if (g96 && !st.clamp) warn(line, 'G96 без ограничения оборотов (нет G50 S...)');
    if ('T' in w) {
      if (!L) {
        st.nextT = w.T;
        if (!(Number.isInteger(w.T) && w.T >= 1 && w.T <= TOOL_SLOTS)) err(line, 'T' + w.T + ': в магазине гнёзда с 1 по ' + TOOL_SLOTS);
      }
      else if (w.T > 0 && w.T % 100 === 0) warn(line, 'T' + String(w.T).padStart(4, '0') + ': корректор 00, инструмент пойдёт без коррекции. Обычно пишут T0101');
    }
    for (const m of b.m) {
      if (m === 3 || m === 4) {
        st.spindle = true;
        if (st.s === null) warn(line, 'Шпиндель включён, а обороты S не заданы');
      } else if (m === 5) st.spindle = false;
      else if (m === 2 || m === 30) {
        st.ended = true;
        if (!L && ((st.rc && !st.rcEnd) || st.rcPend)) warn(line, 'Программа кончилась при включённой G41/G42: нет G40');
      } else if (m === 6 && !L) {
        if (st.rc && !st.rcEnd) warn(line, 'Смена инструмента при включённой G41/G42: сначала отмени G40');
        if (st.nextT === null) warn(line, 'M06 без номера инструмента T');
        else { st.tool = st.nextT; st.needG43 = true; }
      }
      else if (m === 99) st.retSub = true;
      else if (m === 98) {
        // M98 P1000 L3 или M98 P31000: три раза O1000
        if (!(w.P > 0)) err(line, 'В M98 нужен номер подпрограммы P');
        else st.callSub = w.P >= 10000 ? { prog: w.P % 10000, reps: Math.floor(w.P / 10000) } : { prog: w.P, reps: w.L || 1 };
      }
    }

    if (g10) return void doG10(b);
    if (g52) { ['X', 'Y', 'Z'].forEach((a, k) => { if (a in w) st.local[k] = w[a]; }); return; }
    if (g541) {
      if (!(Number.isInteger(w.P) && w.P >= 1 && w.P <= 48)) err(line, 'G54.1 нужен номер базы P1..P48');
      else st.wk = 'G54.1 P' + w.P;
    }
    if (!L) {
      // Коррекция на длину: H из этого кадра или заданный раньше
      if ('H' in w) st.hNum = w.H;
      if (g43) {
        const h = st.hNum;
        if (h === null) err(line, 'G43 без H: не указан номер корректора длины');
        else if (h === 0) warn(line, 'G43 H0: корректор нулевой, длина не учтётся');
        else {
          st.needG43 = false;
          if (st.tool !== null && h !== st.tool) warn(line, 'G43 H' + pad2(h) + ', а в шпинделе T' + pad2(st.tool) + ': обычно номер H равен номеру инструмента');
          if (known && !toolVal(h, 'h')) warn(line, 'Корректор длины H' + pad2(h) + ' в таблице пустой (0)');
        }
      }
      // Коррекция на радиус: включится на ближайшем ходу по X/Y
      if ('D' in w) st.dNum = w.D;
      if (rcCmd === 41 || rcCmd === 42) {
        if (st.dNum === null) err(line, 'G' + rcCmd + ' без D: не указан номер корректора радиуса');
        else {
          const r = toolVal(st.dNum, 'd');
          if (known && !r) warn(line, 'Корректор радиуса D' + pad2(st.dNum) + ' в таблице пустой (0)');
          const rc = { side: rcCmd === 41 ? 1 : -1, r };
          if (st.rc && !st.rcEnd) st.rc = rc; else { st.rcPend = rc; st.rcEnd = false; }
        }
      }
      if (rcCmd === 40) { st.rcPend = null; if (st.rc) st.rcEnd = true; }
    }

    if (g71) return doG71(b, i);
    if (g70) return void doG70(b, i);
    if (g76) return void doG76(b);

    // Токарные циклы одного прохода: кадр с циклом задаёт его, дальше каждый кадр с X или Z повторяет
    if (lcyc) {
      if (!('X' in w || 'U' in w) || !('Z' in w || 'W' in w)) { err(line, 'В цикле G' + lcyc + ' нужны X и Z'); return; }
      st.lc = { type: lcyc, z: st.x, r: st.y };
      return void box(b);
    }
    if (st.lc) {
      if ('X' in w || 'U' in w || 'Z' in w || 'W' in w) box(b);
      return;
    }

    // Циклы сверления: кадр с циклом задаёт его, дальше каждый кадр с X или Y сверлит ещё отверстие
    if (cyc) {
      const q = b.nodot.has('Q') ? w.Q / 1000 : w.Q;   // Q без точки на Fanuc в микронах
      const peck = cyc === 83 || cyc === 73, s = shift();
      if (st.rc) err(line, 'Цикл сверления при включённой G41/G42: сначала G40');
      if (!st.abs) err(line, 'Циклы сверления в G91 пока не поддерживаются');
      else if (!('Z' in w)) err(line, 'В цикле G' + cyc + ' нужен Z (дно отверстия)');
      else if (!('R' in w)) err(line, 'В цикле G' + cyc + ' нужен R (плоскость отвода)');
      else if (w.Z >= w.R) err(line, 'Дно отверстия Z должно быть ниже плоскости R');
      else if (peck && !(q > 0)) err(line, 'В цикле G' + cyc + ' нужен шаг Q больше нуля');
      else st.cycle = { type: cyc, z: w.Z + s[2], r: w.R + s[2], q: peck ? q : 0, init: st.z };
      if (st.cycle) drill(b);
      return;
    }
    if (st.cycle) {
      if ('X' in w || 'Y' in w) {
        if (!st.abs) { err(line, 'Циклы сверления в G91 пока не поддерживаются'); return; }
        drill(b);
      }
      return;
    }

    // Оси рисунка: фрезер X, Y; токарка Z (или W), X (или U)
    const has = (...ls) => ls.some(l => l in w);
    const hasXY = L ? has('X', 'Z', 'U', 'W') : has('X', 'Y');
    const hasAxis = hasXY || (!L && 'Z' in w);
    if (skipMove) {
      // G28 и подобное: где инструмент в координатах детали, неизвестно
      if (!L && 'Z' in w) st.z = 100;
      if (hasXY) st.placed = false;
      return;
    }
    const isArc = st.motion === 2 || st.motion === 3;
    const ci = L ? w.K : w.I, cj = L ? w.I : w.J;             // смещение центра дуги по осям рисунка
    const hasIJ = ci !== undefined || cj !== undefined;
    if (!hasAxis && !(isArc && (hasIJ || 'R' in w) && motionInBlock !== null)) return;

    // k: множитель (диаметр в радиус). absL: абсолютная буква, incL: буква приращения (токарка)
    const target = (absL, incL, cur, k) =>
      absL in w ? (L || st.abs ? w[absL] * k : cur + w[absL] * k)
                : (incL && incL in w ? cur + w[incL] * k : cur);
    // Фрезер: координаты в G90 пересчитываются в систему первой базы
    const s = L ? [0, 0, 0] : shift();
    const mt = (a, k, cur) => a in w ? (st.abs ? w[a] + s[k] : cur + w[a]) : cur;
    const tx = L ? target('Z', 'W', st.x, 1) : mt('X', 0, st.x);
    const ty = L ? target('X', 'U', st.y, 0.5) : mt('Y', 1, st.y);
    const tz = L ? 0 : mt('Z', 2, st.z);
    const from = [st.x, st.y, st.z], to = [tx, ty, tz];
    const moved = tx !== st.x || ty !== st.y;
    const badBase = !L && wkCheck(line);   // при пустой базе проверка высоты Z ничего не скажет

    // Коррекция на радиус: метка хода для построения пути центра фрезы (start, on, end)
    let rc = null;
    if (!L) {
      if (st.rcPend && moved) {
        if (isArc) { err(line, 'Коррекцию G41/G42 нельзя включать на дуге: включай на G00 или G01'); st.rcPend = null; }
        else {
          st.rc = st.rcPend; st.rcPend = null; rc = Object.assign({ phase: 'start' }, st.rc);
          if (Math.hypot(tx - st.x, ty - st.y) < st.rc.r - 1e-9) warn(line, 'Подвод с G41/G42 короче радиуса фрезы: возможен зарез');
        }
      } else if (st.rc && st.rcEnd && moved) {
        if (isArc) err(line, 'Коррекцию нельзя отменять G40 на дуге: отменяй на G00 или G01');
        rc = Object.assign({ phase: 'end' }, st.rc); st.rc = null; st.rcEnd = false;
      } else if (st.rc) rc = Object.assign({ phase: 'on' }, st.rc);
    }

    if (st.motion === 0) {
      // Первый подвод не рисуем: откуда идёт инструмент, неизвестно
      if (st.placed) {
        sink.push({ type: 'rapid', pts: [from, to], line, rc });
        if (!L && !badBase && (tz - s[2] < 0 || (st.z - s[2] < 0 && moved))) warn(line, 'Быстрый ход G00 ниже Z0: возможен удар в материал');
      }
    } else {
      cutChecks(line);
      if (!isArc) {
        sink.push({ type: 'feed', pts: [from, to], line, rc });
      } else {
        const cw = st.motion === 2;
        let cx, cy, ok = true;
        if ('R' in w) {
          const dx = tx - st.x, dy = ty - st.y, d = Math.hypot(dx, dy), r = Math.abs(w.R);
          if (d < 1e-9) { err(line, 'Дуга с R: начало и конец совпадают. Для полного круга нужны ' + (L ? 'I/K' : 'I/J')); ok = false; }
          else if (d > 2 * r + 0.001) { err(line, 'Радиус R' + num(r) + ' слишком мал: между точками ' + num(d) + ' мм'); ok = false; }
          else {
            const h = Math.sqrt(Math.max(0, r * r - d * d / 4));
            // Центр справа от хода для G02, слева для G03; отрицательный R (дуга больше 180) меняет сторону
            const side = (cw ? 1 : -1) * (w.R < 0 ? -1 : 1);
            cx = st.x + dx / 2 + side * h * dy / d;
            cy = st.y + dy / 2 - side * h * dx / d;
          }
        } else if (hasIJ) {
          cx = st.x + (ci || 0); cy = st.y + (cj || 0);
          const r0 = Math.hypot(ci || 0, cj || 0), r1 = Math.hypot(tx - cx, ty - cy);
          if (r0 < 1e-9) { err(line, 'Дуга: ' + (L ? 'I и K' : 'I и J') + ' равны нулю'); ok = false; }
          else if (Math.abs(r0 - r1) > 0.01) {
            err(line, 'Конец дуги не лежит на окружности: радиус в начале ' + num(r0) + ', в конце ' + num(r1));
            ok = false;
          }
        } else { err(line, 'Для дуги нужен R или ' + (L ? 'I/K' : 'I/J')); ok = false; }

        if (ok) {
          const a0 = Math.atan2(st.y - cy, st.x - cx), a1 = Math.atan2(ty - cy, tx - cx);
          const r = Math.hypot(st.x - cx, st.y - cy);
          let sweep = cw ? a0 - a1 : a1 - a0;
          while (sweep <= 1e-9) sweep += 2 * Math.PI;   // совпали начало и конец: полный круг
          const steps = Math.max(8, Math.ceil(sweep / (Math.PI / 72)));   // шаг 2.5 градуса
          const pts = [from];
          for (let k = 1; k < steps; k++) {
            const a = a0 + (cw ? -1 : 1) * sweep * k / steps;
            pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a), st.z + (tz - st.z) * k / steps]);
          }
          pts.push(to);
          sink.push({ type: 'arc', pts, line, rc });
        }
      }
    }
    st.x = tx; st.y = ty; st.z = tz;
    if (hasXY) st.placed = true;
  }

  const stack = [];   // вызовы подпрограмм: { ret: куда вернуться, at: начало подпрограммы, reps: сколько раз осталось }
  let steps = 0;
  for (let i = 0; i < blocks.length; i++) {
    const { line } = blocks[i];
    if (st.ended) {
      // После M30 обычно лежат подпрограммы (кадр с O-номером), это не ошибка
      if (!('O' in blocks[i].w)) warn(line, 'Кадр после M30 не выполняется');
      break;
    }
    if (++steps > 20000) { err(line, 'Программа не заканчивается (зациклилась)'); break; }
    const jump = exec(blocks[i], i);
    if (jump !== undefined) i = jump;
    if (st.callSub) {
      const { prog, reps } = st.callSub;
      st.callSub = null;
      const at = blocks.findIndex(x => x.w.O === prog);
      if (at < 0) err(line, 'Не найдена подпрограмма O' + prog);
      else if (stack.length >= 4) err(line, 'Слишком глубокая вложенность подпрограмм (больше 4)');
      else { stack.push({ ret: i, at, reps }); i = at - 1; }
    } else if (st.retSub) {
      st.retSub = false;
      const top = stack[stack.length - 1];
      if (!top) break;                        // M99 в главной программе: дальше не идём
      if (--top.reps > 0) i = top.at - 1;
      else { stack.pop(); i = top.ret; }
    }
  }

  if (blocks.length && !st.ended) warn(lines.length, 'Нет M30 в конце программы');
  const comp = !L && moves.some(m => m.rc);
  return { moves: comp ? applyComp(moves, warn) : moves, issues, work: st.work, contour: comp ? moves : null };
}

// Коррекция на радиус G41/G42: путь центра фрезы. Каждый отрезок сдвигается на r вбок,
// наружный угол обходится дугой вокруг вершины, во внутреннем отрезки обрезаются по точке пересечения.
function applyComp(moves, warn) {
  const out = [];
  for (let i = 0; i < moves.length;) {
    if (!moves[i].rc || moves[i].rc.phase !== 'start') { out.push(moves[i]); i++; continue; }
    let j = i + 1;
    while (j < moves.length && moves[j].rc && moves[j].rc.phase === 'on') j++;
    if (j < moves.length && moves[j].rc && moves[j].rc.phase === 'end') j++;
    out.push(...offsetRun(moves.slice(i, j), warn));
    i = j;
  }
  return out;
}

function offsetRun(run, warn) {
  const dirOf = (a, b) => {
    const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy);
    return l < 1e-9 ? null : [dx / l, dy / l];
  };
  const add = (p, n) => [p[0] + n[0], p[1] + n[1], p[2]];
  const segs = [];   // все отрезки прогона по порядку: [начало, конец, номер хода]
  run.forEach((m, k) => { for (let q = 1; q < m.pts.length; q++) segs.push([m.pts[q - 1], m.pts[q], k]); });
  const res = run.map(m => ({ type: m.type, line: m.line, pts: [] }));
  let cur = run[0].pts[0].slice();
  let prev = null;   // предыдущий смещённый отрезок: точка на нём (a), направление (d), начало после обрезки (s)
  let warned = false;
  for (let q = 0; q < segs.length; q++) {
    const [a, b, k] = segs[q], m = run[k], out = res[k].pts;
    const { side, r } = m.rc;
    const nrm = d => [-d[1] * side * r, d[0] * side * r];   // G41: влево от хода
    if (!out.length) out.push(cur);
    if (m.rc.phase === 'start') {
      // Подвод: конец сдвигается перпендикулярно следующему отрезку
      let nd = null;
      for (let t = q + 1; t < segs.length && !nd; t++) nd = dirOf(segs[t][0], segs[t][1]);
      cur = nd ? add(b, nrm(nd)) : b.slice();
      out.push(cur); prev = null;
      continue;
    }
    if (m.rc.phase === 'end') { cur = b.slice(); out.push(cur); prev = null; continue; }
    const d = dirOf(a, b);
    if (!d) { cur = [cur[0], cur[1], b[2]]; out.push(cur); continue; }   // ход только по Z
    const n = nrm(d), a2 = add(a, n), b2 = add(b, n);
    let start = a2;
    if (prev && Math.hypot(a2[0] - cur[0], a2[1] - cur[1]) > 1e-6) {
      const cross = prev.d[0] * d[1] - prev.d[1] * d[0];
      if (side * cross > 1e-12) {
        // Внутренний угол: пересечение двух смещённых прямых
        const t = ((a2[0] - prev.a[0]) * d[1] - (a2[1] - prev.a[1]) * d[0]) / cross;
        const X = [prev.a[0] + prev.d[0] * t, prev.a[1] + prev.d[1] * t];
        // Отрезок после обрезки развернулся: фреза больше угла или радиуса скругления
        const back1 = (X[0] - prev.s[0]) * prev.d[0] + (X[1] - prev.s[1]) * prev.d[1] < -1e-6;
        const back2 = (b2[0] - X[0]) * d[0] + (b2[1] - X[1]) * d[1] < -1e-6;
        if ((back1 || back2) && !warned) {
          warn(m.line, 'Фреза не помещается во внутренний угол или скругление: будет зарез, станок выдаст тревогу');
          warned = true;
        }
        cur[0] = X[0]; cur[1] = X[1];   // cur общий с концом предыдущего отрезка: сдвигаются оба
        start = cur.slice();
      } else {
        // Наружный угол: дуга радиуса r вокруг вершины
        const u = [cur[0] - a[0], cur[1] - a[1]], v = [a2[0] - a[0], a2[1] - a[1]];
        const da = Math.atan2(u[0] * v[1] - u[1] * v[0], u[0] * v[0] + u[1] * v[1]);
        const a0 = Math.atan2(u[1], u[0]), steps = Math.max(2, Math.ceil(Math.abs(da) / (Math.PI / 36)));
        for (let e = 1; e < steps; e++) out.push([a[0] + r * Math.cos(a0 + da * e / steps), a[1] + r * Math.sin(a0 + da * e / steps), a[2]]);
        out.push(a2);
      }
    }
    cur = b2; out.push(cur); prev = { a: a2, d, s: start };
  }
  return res.filter(x => x.pts.length > 1);
}

// Сравнение резания ученика с эталоном. Быстрые ходы и резание "по воздуху" не сравниваются.
// Воздух: фрезер выше Z0; токарка правее Z0, ниже оси или снаружи заготовки диаметром stockD.
// Направление и порядок проходов не важны, важна только геометрия.
// Возвращает { ok, missing: эталон обработан не весь, extraLine: строка с лишним резанием или null }
function comparePaths(userMoves, refMoves, mode, stockD, tol = 0.05) {
  const E = 1e-9;
  const isAir = mode === 'lathe'
    ? p => p[0] > E || p[1] < -E || (stockD && p[1] > stockD / 2 + E)
    : p => p[2] > E;
  const segs = moves => {
    const out = [];
    for (const m of moves) if (m.type !== 'rapid')
      for (let i = 1; i < m.pts.length; i++) out.push([m.pts[i - 1], m.pts[i], m.line]);
    return out;
  };
  // Точки вдоль отрезка примерно через 1 мм, без тех, что в воздухе
  const samples = ([a, b]) => {
    const n = Math.min(200, Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]))));
    const pts = [];
    for (let i = 0; i <= n; i++) {
      const p = [0, 1, 2].map(k => a[k] + (b[k] - a[k]) * i / n);
      if (!isAir(p)) pts.push(p);
    }
    return pts;
  };
  const dist = (p, [a, b]) => {
    const d = [0, 1, 2].map(k => b[k] - a[k]);
    const len2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
    const t = len2 ? Math.max(0, Math.min(1, [0, 1, 2].reduce((s, k) => s + (p[k] - a[k]) * d[k], 0) / len2)) : 0;
    return Math.hypot(...[0, 1, 2].map(k => p[k] - a[k] - d[k] * t));
  };
  const us = segs(userMoves), rs = segs(refMoves);
  const near = (p, list) => list.some(s => dist(p, s) <= tol);
  const missing = rs.some(s => samples(s).some(p => !near(p, us)));
  const bad = us.find(s => samples(s).some(p => !near(p, rs)));
  return { ok: !missing && !bad, missing, extraLine: bad ? bad[2] : null };
}

if (typeof module !== 'undefined') module.exports = { runProgram, comparePaths, DEFAULT_MACHINE };
