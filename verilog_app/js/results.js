/* ==========================================================================
   VeriLearn result view (results.js)
   Summary + per-sample table (truth table for small combinational circuits),
   your output next to the expected output, mismatches highlighted.
   ========================================================================== */
(function () {
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const PHASE = { 1: 'דוגמה', 2: 'איפוס', 3: 'בדיקה' };

  function fmt(bits, radix) { return window.fmtBits ? window.fmtBits(bits, radix) : bits; }

  class ResultsView {
    constructor(el) { this.el = typeof el === 'string' ? document.getElementById(el) : el; this.radix = 'd'; this.onlyBad = false; }

    clear() { if (this.el) this.el.innerHTML = ''; }

    render(result) {
      this.result = result;
      if (!this.el) return;
      if (!result || !result.info) { this.el.innerHTML = ''; return; }
      if (result.status === 'Compile Error' || !result.rows) { this.el.innerHTML = this.hintsHtml(result); return; }
      this.draw();
    }

    hintsHtml(r) {
      const items = [...(r.hints || []), ...(r.notes || [])];
      if (!items.length) return '';
      return `<div class="res-notes">${items.map(h => `<div class="res-note">💡 ${esc(h)}</div>`).join('')}</div>`;
    }

    draw() {
      const r = this.result; const info = r.info;
      const clk = info.inputs.find(p => p.role === 'clock');
      const ins = info.inputs.filter(p => p !== clk);
      const outs = info.outputs;
      const rows = this.onlyBad ? r.rows.filter(x => x.mismatch) : r.rows;
      const badOut = Object.entries(r.perOutput || {}).filter(([, n]) => n > 0);
      const title = r.truthTable ? 'טבלת אמת: הפלט שלך מול הפלט הצפוי' : (clk ? 'מחזורי שעון שנבדקו (ערכים אחרי עליית השעון)' : 'דגימות שנבדקו');
      const shown = r.rows.length; const total = r.totalSamples;

      const head = `<tr><th>#</th>${clk ? '' : ''}${ins.map(p => `<th class="res-in">${esc(p.name)}${p.w > 1 ? `<span class="res-w">[${p.w - 1}:0]</span>` : ''}</th>`).join('')}${outs.map(o => `<th class="res-out" colspan="2">${esc(o.name)}${o.w > 1 ? `<span class="res-w">[${o.w - 1}:0]</span>` : ''}<div class="res-sub"><span>שלך</span><span>צפוי</span></div></th>`).join('')}</tr>`;
      const body = rows.map(row => {
        const tag = r.truthTable && row.phase === 3 ? '' : `<span class="res-phase res-phase-${row.phase}">${PHASE[row.phase] || ''}</span>`;
        return `<tr class="${row.mismatch ? 'res-bad' : ''}"><td class="res-n">${row.n}${tag}</td>${ins.map(p => `<td class="res-in">${esc(fmt(row.inputs[p.name], this.radix))}</td>`).join('')}${outs.map(o => {
          const bad = row.bad[o.name];
          return `<td class="res-you${bad ? ' res-cell-bad' : ''}">${esc(fmt(row.yours[o.name], this.radix))}</td><td class="res-ref">${esc(fmt(row.ref[o.name], this.radix))}</td>`;
        }).join('')}</tr>`;
      }).join('');

      this.el.innerHTML = `
        ${this.hintsHtml(r)}
        <div class="res-box">
          <div class="res-toolbar">
            <strong>${title}</strong>
            <span class="res-count">${total ? `נבדקו ${total} דגימות${shown < total ? ` · מוצגות ${shown}` : ''}` : ''}</span>
            <span class="wave-spacer"></span>
            ${r.mismatches ? `<label class="wave-chk"><input type="checkbox" data-a="bad"${this.onlyBad ? ' checked' : ''}> רק שגיאות</label>` : ''}
            <select data-a="radix"><option value="d"${this.radix === 'd' ? ' selected' : ''}>DEC</option><option value="h"${this.radix === 'h' ? ' selected' : ''}>HEX</option><option value="b"${this.radix === 'b' ? ' selected' : ''}>BIN</option></select>
          </div>
          ${badOut.length ? `<div class="res-outsum">${badOut.map(([k, n]) => `<span class="res-chip-bad">${esc(k)}: ${n} שגויות</span>`).join('')}</div>` : ''}
          <div class="res-scroll" dir="ltr"><table class="res-table"><thead>${head}</thead><tbody>${body || `<tr><td colspan="99" class="res-empty">אין שורות להצגה</td></tr>`}</tbody></table></div>
          ${shown < total ? `<div class="res-foot">מוצגות דוגמאות השיעור, ${r.truthTable ? '' : 'הדגימות הראשונות, '}והשגיאות הראשונות. כל ${total} הדגימות נבדקו.</div>` : ''}
        </div>`;
      const rs = this.el.querySelector('[data-a="radix"]'); if (rs) rs.onchange = e => { this.radix = e.target.value; this.draw(); };
      const ob = this.el.querySelector('[data-a="bad"]'); if (ob) ob.onchange = e => { this.onlyBad = e.target.checked; this.draw(); };
    }
  }

  window.ResultsView = ResultsView;
})();
