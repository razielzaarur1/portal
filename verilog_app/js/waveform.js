/* ==========================================================================
   VeriLearn waveform viewer (waveform.js)
     - Parses the VCD written by Icarus Verilog
     - Shows inputs, then every output as a pair: yours / expected (reference)
       with the mismatching time ranges highlighted
     - Optional internal signals of the student's design
     - Zoom, fit, cursor with values, radix (dec / hex / bin)
   ========================================================================== */

function parseVCD(text) {
  if (!text || typeof text !== 'string') return null;
  const vars = {}; const order = []; const scope = [];
  let t = 0, defs = true, tEnd = null, inDumpoff = false, timescale = '1ns';
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (defs) {
      if (line.startsWith('$timescale')) {
        let ts = line.replace('$timescale', '').replace('$end', '').trim();
        if (!ts && lines[i + 1]) ts = lines[i + 1].trim();
        timescale = ts.replace(/\s+/g, '') || timescale;
      } else if (line.startsWith('$scope')) { const p = line.split(/\s+/); scope.push(p[2]); }
      else if (line.startsWith('$upscope')) scope.pop();
      else if (line.startsWith('$var')) {
        const p = line.split(/\s+/);
        const width = parseInt(p[2], 10) || 1; const id = p[3]; const name = p[4];
        const full = [...scope, name].join('.');
        if (!vars[id]) { vars[id] = { id, name: full, base: name, scope: scope.join('.'), width, type: p[1], vals: [] }; order.push(id); }
        else vars[id].aliases = (vars[id].aliases || []).concat(full);
      } else if (line.startsWith('$enddefinitions')) defs = false;
      continue;
    }
    if (line[0] === '#') { t = parseInt(line.slice(1), 10) || 0; continue; }
    if (line.startsWith('$dumpoff')) { inDumpoff = true; if (tEnd === null) tEnd = t; continue; }
    if (line.startsWith('$dumpon')) { inDumpoff = false; continue; }
    if (line[0] === '$') continue;
    if (inDumpoff || tEnd !== null) continue;
    let id, v;
    if ('bBrR'.includes(line[0])) { const sp = line.indexOf(' '); v = line.slice(1, sp).toLowerCase(); id = line.slice(sp + 1).trim(); }
    else { v = line[0].toLowerCase(); id = line.slice(1).trim(); }
    const vr = vars[id]; if (!vr) continue;
    if (vr.type === 'real') continue;
    v = v.length < vr.width ? padBits(v, vr.width) : v;
    const a = vr.vals;
    if (a.length && a[a.length - 1][0] === t) a[a.length - 1][1] = v;
    else if (!a.length || a[a.length - 1][1] !== v) a.push([t, v]);
  }
  const tmax = tEnd !== null ? tEnd : t;
  return { vars, order, tmax: Math.max(tmax, 1), timescale };
}

// VCD drops leading zeros; x/z extend
function padBits(v, w) { const f = v[0] === 'x' || v[0] === 'z' ? v[0] : '0'; return f.repeat(w - v.length) + v; }

function fmtBits(bits, radix, signed) {
  if (bits == null) return '';
  if (/[xz]/.test(bits)) {
    if (/^x+$/.test(bits)) return 'x'; if (/^z+$/.test(bits)) return 'z';
    if (radix === 'h' && bits.length % 4 === 0) { let s = ''; for (let i = 0; i < bits.length; i += 4) { const nib = bits.slice(i, i + 4); s += /x/.test(nib) ? 'x' : /z/.test(nib) ? 'z' : parseInt(nib, 2).toString(16).toUpperCase(); } return s; }
    return bits;
  }
  if (bits.length === 1) return bits;
  if (radix === 'b') return bits;
  const n = BigInt('0b' + bits);
  if (radix === 'h') return n.toString(16).toUpperCase();
  if (signed && bits[0] === '1') return (n - (1n << BigInt(bits.length))).toString();
  return n.toString();
}
const bitsKnownDiffer = (u, r) => { if (u == null || r == null) return false; for (let i = 0; i < r.length; i++) { const rb = r[i]; if ((rb === '0' || rb === '1') && u[i] !== rb) return true; } return false; };
const escHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

class WaveformRenderer {
  constructor(containerId) {
    this.container = typeof containerId === 'string' ? document.getElementById(containerId) : containerId;
    this.data = null; this.radix = 'd'; this.zoom = 1; this.cursor = null; this.showInternal = false;
  }

  clear() { if (this.container) this.container.innerHTML = ''; this.data = null; }

  // vcd: VCD text; info: {inputs, outputs} from the grader
  render(vcd, info) {
    if (!this.container) return;
    const d = parseVCD(vcd);
    if (!d || !d.order.length) { this.container.innerHTML = `<div class="wave-empty">אין נתוני גלים / No waveform data</div>`; return; }
    this.data = d; this.info = info || null;
    this.rows = this.buildRows(d, info);
    this.zoom = 1; this.cursor = null;
    this.draw();
  }

  buildRows(d, info) {
    const byName = new Map(); d.order.forEach(id => byName.set(d.vars[id].name, d.vars[id]));
    const rows = [];
    const inputs = info ? info.inputs.map(p => p.name) : d.order.map(id => d.vars[id]).filter(v => v.scope === 'tb' && !/__ref$|^tb_/.test(v.base) && !d.order.some(o => d.vars[o].base === v.base + '__ref')).map(v => v.base);
    const outputs = info ? info.outputs.map(p => p.name) : d.order.map(id => d.vars[id]).filter(v => v.scope === 'tb' && byName.has('tb.' + v.base + '__ref')).map(v => v.base);
    for (const n of inputs) { const v = byName.get('tb.' + n); if (v) rows.push({ kind: 'in', label: n, v, role: info && (info.inputs.find(p => p.name === n) || {}).role }); }
    for (const n of outputs) {
      const v = byName.get('tb.' + n), r = byName.get('tb.' + n + '__ref');
      if (v) rows.push({ kind: 'out', label: n, sub: 'שלך', v, ref: r });
      if (r) rows.push({ kind: 'ref', label: n, sub: 'צפוי', v: r });
    }
    const known = new Set([...inputs, ...outputs]);
    const internal = d.order.map(id => d.vars[id]).filter(v => v.scope.startsWith('tb.uut') && !(v.scope === 'tb.uut' && known.has(v.base)));
    internal.forEach(v => rows.push({ kind: 'int', label: v.name.replace(/^tb\.uut\./, ''), v }));
    return rows;
  }

  valueAt(v, t) {
    const a = v.vals; if (!a.length || t < a[0][0]) return null;
    let lo = 0, hi = a.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (a[m][0] <= t) lo = m; else hi = m - 1; }
    return a[lo][1];
  }

  mismatchSpans(row) {
    if (!row.ref) return [];
    const times = [...new Set([...row.v.vals.map(x => x[0]), ...row.ref.vals.map(x => x[0])])].sort((a, b) => a - b);
    const spans = []; const T = this.data.tmax;
    for (let i = 0; i < times.length; i++) {
      const t = times[i], t2 = i + 1 < times.length ? times[i + 1] : T;
      if (t2 <= t) continue;
      if (bitsKnownDiffer(this.valueAt(row.v, t), this.valueAt(row.ref, t))) {
        if (spans.length && spans[spans.length - 1][1] === t) spans[spans.length - 1][1] = t2; else spans.push([t, t2]);
      }
    }
    return spans;
  }

  draw() {
    const d = this.data; const T = d.tmax;
    const visible = this.rows.filter(r => r.kind !== 'int' || this.showInternal);
    const nInternal = this.rows.filter(r => r.kind === 'int').length;
    const width0 = Math.max(320, (this.container.clientWidth || 640) - 170);
    const W = Math.round(width0 * this.zoom);
    const px = t => (t / T) * W;
    const RH = 30, TOP = 22;
    const H = TOP + visible.length * RH + 4;
    const radix = this.radix;
    let svg = '';
    // time grid
    const unit = timeUnit(d.timescale);
    const step = niceStep(T / unit.div / Math.max(4, W / 90)) * unit.div;
    for (let t = 0; t <= T; t += step) {
      const x = px(t);
      svg += `<line x1="${x}" y1="${TOP - 4}" x2="${x}" y2="${H}" class="wv-grid"/><text x="${x + 2}" y="12" class="wv-tick">${+(t / unit.div).toFixed(3)}</text>`;
    }
    const allSpans = [];
    visible.forEach((row, i) => {
      const y0 = TOP + i * RH; const hi = y0 + 6, lo = y0 + RH - 8, mid = (hi + lo) / 2;
      if (i % 2) svg += `<rect x="0" y="${y0}" width="${W}" height="${RH}" class="wv-band"/>`;
      if (row.kind === 'out') {
        const spans = this.mismatchSpans(row); row.spans = spans;
        spans.forEach(([a, b]) => { svg += `<rect x="${px(a)}" y="${y0 + 1}" width="${Math.max(2, px(b) - px(a))}" height="${RH * 2 - 2}" class="wv-bad"/>`; allSpans.push([a, b]); });
      }
      const cls = row.kind === 'ref' ? 'wv-ref' : row.kind === 'int' ? 'wv-int' : row.kind === 'in' ? 'wv-in' : 'wv-out';
      const vals = row.v.vals;
      for (let k = 0; k < vals.length; k++) {
        const [t, v] = vals[k]; const t2 = k + 1 < vals.length ? vals[k + 1][0] : T;
        if (t2 < t) continue;
        const x1 = px(t), x2 = px(t2);
        if (row.v.width === 1) {
          if (v === '1' || v === '0') {
            const y = v === '1' ? hi : lo;
            svg += `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" class="${cls}"/>`;
            if (k > 0) { const pv = vals[k - 1][1]; const py = pv === '1' ? hi : pv === '0' ? lo : mid; if (py !== y) svg += `<line x1="${x1}" y1="${py}" x2="${x1}" y2="${y}" class="${cls}"/>`; }
            if (v === '1') svg += `<rect x="${x1}" y="${hi}" width="${Math.max(0, x2 - x1)}" height="${lo - hi}" class="${cls}-fill"/>`;
          } else {
            svg += `<rect x="${x1}" y="${hi}" width="${Math.max(1, x2 - x1)}" height="${lo - hi}" class="wv-x${v === 'z' ? ' wv-z' : ''}"/>`;
          }
        } else {
          const isX = /[xz]/.test(v); const e = Math.min(4, (x2 - x1) / 3);
          svg += `<polygon points="${x1},${mid} ${x1 + e},${hi} ${x2 - e},${hi} ${x2},${mid} ${x2 - e},${lo} ${x1 + e},${lo}" class="${isX ? 'wv-x' : cls + '-bus'}"/>`;
          const label = fmtBits(v, radix, false);
          const room = x2 - x1 - 2 * e;
          if (room > 10) svg += `<text x="${(x1 + x2) / 2}" y="${mid + 4}" class="wv-val">${escHtml(fitText(label, room))}</text>`;
        }
      }
    });
    // mismatch markers on the axis
    allSpans.forEach(([a, b]) => svg += `<rect x="${px(a)}" y="${TOP - 6}" width="${Math.max(3, px(b) - px(a))}" height="5" class="wv-bad-mark"/>`);
    if (this.cursor !== null) svg += `<line x1="${px(this.cursor)}" y1="${TOP - 6}" x2="${px(this.cursor)}" y2="${H}" class="wv-cursor"/>`;

    const names = visible.map((row, i) => {
      const val = this.cursor !== null ? fmtBits(this.valueAt(row.v, this.cursor), radix) : '';
      const bad = row.kind === 'out' && this.cursor !== null && (row.spans || []).some(([a, b]) => this.cursor >= a && this.cursor < b);
      const w = row.v.width > 1 ? `<span class="wv-w">[${row.v.width - 1}:0]</span>` : '';
      const tag = row.kind === 'out' ? '<span class="wv-tag wv-tag-you">שלך</span>' : row.kind === 'ref' ? '<span class="wv-tag wv-tag-ref">צפוי</span>' : row.kind === 'in' ? '<span class="wv-tag">in</span>' : '';
      return `<div class="wv-name${row.kind === 'ref' ? ' wv-name-ref' : ''}${bad ? ' wv-name-bad' : ''}" style="height:${RH}px" title="${escHtml(row.v.name)}">
        <span class="wv-label">${escHtml(row.label)}${w}</span>${tag}<span class="wv-cur">${escHtml(val)}</span></div>`;
    }).join('');

    const totalBad = this.rows.filter(r => r.kind === 'out').reduce((s, r) => s + (r.spans ? r.spans.length : 0), 0);
    this.container.innerHTML = `
      <div class="wave-box">
        <div class="wave-toolbar">
          <strong>גלי אותות</strong>
          <span class="wave-hint">${totalBad ? `<span class="wv-badge-bad">${totalBad} קטעים שגויים מסומנים באדום</span>` : '<span class="wv-badge-ok">אין הבדלים בקטע המוצג</span>'}</span>
          <span class="wave-spacer"></span>
          <button data-a="zin" title="Zoom in">+</button><button data-a="zout" title="Zoom out">−</button><button data-a="fit" title="Fit">Fit</button>
          ${totalBad ? '<button data-a="nextbad" title="Next mismatch">השגיאה הבאה ›</button>' : ''}
          <select data-a="radix" title="Radix"><option value="d"${radix === 'd' ? ' selected' : ''}>DEC</option><option value="h"${radix === 'h' ? ' selected' : ''}>HEX</option><option value="b"${radix === 'b' ? ' selected' : ''}>BIN</option></select>
          ${nInternal ? `<label class="wave-chk"><input type="checkbox" data-a="int"${this.showInternal ? ' checked' : ''}> אותות פנימיים (${nInternal})</label>` : ''}
        </div>
        <div class="wave-body" dir="ltr">
          <div class="wave-names" style="padding-top:${TOP}px">${names}</div>
          <div class="wave-scroll"><svg width="${W}" height="${H}" class="wave-svg">${svg}</svg></div>
        </div>
        <div class="wave-foot">זמן ב-${unit.name} · מוצגים ${+(T / unit.div).toFixed(1)} ${unit.name} ראשונים${this.cursor !== null ? ` · סמן ב-${+(this.cursor / unit.div).toFixed(2)} ${unit.name}` : ''} · לחץ על הגרף כדי לראות ערכים</div>
      </div>`;
    this.bind(px, W, T);
  }

  bind(px, W, T) {
    const c = this.container;
    const scroller = c.querySelector('.wave-scroll');
    if (this.scrollLeft) scroller.scrollLeft = this.scrollLeft;
    c.querySelector('[data-a="zin"]').onclick = () => { this.zoom = Math.min(64, this.zoom * 2); this.keepScroll(scroller, 2); this.draw(); };
    c.querySelector('[data-a="zout"]').onclick = () => { this.zoom = Math.max(1, this.zoom / 2); this.keepScroll(scroller, 0.5); this.draw(); };
    c.querySelector('[data-a="fit"]').onclick = () => { this.zoom = 1; this.scrollLeft = 0; this.draw(); };
    c.querySelector('[data-a="radix"]').onchange = (e) => { this.radix = e.target.value; this.scrollLeft = scroller.scrollLeft; this.draw(); };
    const ic = c.querySelector('[data-a="int"]'); if (ic) ic.onchange = (e) => { this.showInternal = e.target.checked; this.scrollLeft = scroller.scrollLeft; this.draw(); };
    const nb = c.querySelector('[data-a="nextbad"]');
    if (nb) nb.onclick = () => {
      const spans = this.rows.filter(r => r.spans).flatMap(r => r.spans).sort((a, b) => a[0] - b[0]);
      const next = spans.find(s => this.cursor === null || s[0] > this.cursor) || spans[0];
      if (!next) return;
      this.cursor = next[0] + Math.min(0.5, (next[1] - next[0]) / 2);
      if (this.zoom < 4) this.zoom = 4;
      this.draw();
      const sc = this.container.querySelector('.wave-scroll'); const svgW = sc.scrollWidth; sc.scrollLeft = Math.max(0, (this.cursor / T) * svgW - sc.clientWidth / 3); this.scrollLeft = sc.scrollLeft;
    };
    const svg = c.querySelector('.wave-svg');
    const pick = (ev) => { const r = svg.getBoundingClientRect(); const t = ((ev.clientX - r.left) / r.width) * T; this.cursor = Math.max(0, Math.min(T, t)); this.scrollLeft = scroller.scrollLeft; this.draw(); };
    svg.addEventListener('click', pick);
  }

  keepScroll(scroller, f) { const center = scroller.scrollLeft + scroller.clientWidth / 2; this.scrollLeft = Math.max(0, center * f - scroller.clientWidth / 2); }
}

function timeUnit(ts) {
  const m = /^(\d+)(s|ms|us|ns|ps|fs)$/.exec(ts || '');
  if (!m) return { div: 1, name: 'יח׳' };
  const exp = { s: 0, ms: -3, us: -6, ns: -9, ps: -12, fs: -15 }[m[2]];
  const ns = +m[1] * Math.pow(10, exp + 9);
  return ns < 1 ? { div: 1 / ns, name: 'ns' } : { div: 1 / ns, name: 'ns' };
}
function niceStep(raw) {
  const p = Math.pow(10, Math.floor(Math.log10(Math.max(raw, 1e-9))));
  for (const m of [1, 2, 5, 10]) if (m * p >= raw) return m * p;
  return 10 * p;
}
function fitText(s, room) { const max = Math.max(1, Math.floor(room / 7)); return s.length > max ? s.slice(0, Math.max(1, max - 1)) + '…' : s; }

window.parseVCD = parseVCD;
window.fmtBits = fmtBits;
window.WaveformRenderer = WaveformRenderer;
