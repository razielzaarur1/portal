/* ==========================================================================
   VeriLearn live schematic (circuit.js)
     - Builds a gate-level schematic from the student's own code (VLog front end)
       gates, multiplexers, arithmetic blocks, registers, memories, instances
     - Layered left-to-right layout with orthogonal, net-grouped wiring
     - Live simulation: click inputs to change them, step / run the clock;
       every wire shows its current value (0 / 1 / x / z / bus value)
     - Live truth table for small combinational designs
   ========================================================================== */
(function () {
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const GATE_OF = { '&': 'and', '|': 'or', '^': 'xor', '~^': 'xnor', '&&': 'and', '||': 'or' };
  const BOX_LABEL = { '+': '+', '-': '−', '*': '×', '/': '÷', '%': 'mod', '**': 'pow', '==': '=', '!=': '≠', '===': '≡', '!==': '≢', '<': '<', '<=': '≤', '>': '>', '>=': '≥', '<<': '≪', '>>': '≫', '<<<': '≪', '>>>': '≫ₛ' };
  const textW = (s, px = 7) => String(s).length * px;

  // ---------------------------------------------------------------- graph
  class GraphBuilder {
    constructor(design) {
      this.d = design; this.nodes = []; this.edges = []; this.memo = new Map(); this.netSrc = new Map(); this.pendingRefs = [];
      this.warn = [];
    }
    node(type, opts) {
      const n = Object.assign({ id: this.nodes.length, type, ins: [], outs: [{ name: '' }] }, opts);
      this.nodes.push(n); return n;
    }
    link(src, dst, pin) {
      // src: {node, pin} | {net}
      if (!src) return;
      this.edges.push({ src, dst, pin });
    }

    build() {
      const d = this.d;
      const instPaths = d.instances.map(i => i.path);
      const isTop = p => !p || !instPaths.some(ip => p.startsWith(ip)); // top module (incl. generate blocks)
      const top = n => isTop(n.path);
      // ports
      d.inputs.forEach(n => { const p = this.node('in', { label: n.local, net: n, w: n.w, outs: [{ name: '', ir: null, net: n }] }); this.netSrc.set(n, { node: p, pin: 0 }); });
      // memories at top level
      d.nets.filter(n => top(n) && n.mem).forEach(n => {
        const m = this.node('mem', { label: n.local, net: n, w: n.w, ins: [], outs: [{ name: '', net: n }] });
        this.netSrc.set(n, { node: m, pin: 0 });
      });
      // instances
      d.instances.filter(i => isTop(i.parentPath)).forEach(inst => {
        const ins = inst.pins.filter(p => p.dir === 'input'), outs = inst.pins.filter(p => p.dir !== 'input');
        const box = this.node('inst', { label: inst.name, sub: inst.mod, inst, ins: ins.map(p => ({ name: p.port.local, net: p.port })), outs: outs.map(p => ({ name: p.port.local, net: p.port })) });
        inst.box = box;
        ins.forEach((p, i) => { if (p.expr) this.pendingRefs.push(() => this.link(this.expr(p.expr), box, i)); });
        outs.forEach((p, i) => { this.netSrc.set(p.port, { node: box, pin: i }); });
      });
      // registers (clocked processes at top level)
      d.procs.filter(p => isTop(p.path)).forEach(proc => {
        const clkT = proc.trig.find(t => d.clocks.includes(t.net)) || proc.trig.find(t => !/rst|reset|clr|clear/i.test(t.net.local)) || proc.trig[0];
        proc.updates.forEach(u => {
          let e = u.expr; let reset = null;
          // async reset: outer "if (rst) q <= const" on an extra edge signal
          if (proc.trig.length > 1) {
            const inner = stripCast(e);
            if (inner.op === 'cond') {
              const cnd = stripCast(inner.a[0]);
              const refs = refNets(cnd);
              const rt = refs.size === 1 ? proc.trig.find(t => t !== clkT && refs.has(t.net)) : null;
              if (rt && stripCast(inner.a[1]).op === 'const') { reset = { net: rt.net, val: stripCast(inner.a[1]).val, edge: rt.edge, cond: cnd }; e = inner.a[2]; }
            }
          }
          const ff = this.node('dff', { label: u.net.local, net: u.net, w: u.net.w, edge: clkT.edge, reset,
            ins: [{ name: 'D' }, { name: clkT.edge === 'neg' ? '▷○' : '▷', clock: true }].concat(reset ? [{ name: reset.edge === 'neg' ? 'R̅' : 'R' }] : []),
            outs: [{ name: 'Q', net: u.net }] });
          this.netSrc.set(u.net, { node: ff, pin: 0 });
          const ue = e;
          this.pendingRefs.push(() => {
            this.link(this.expr(ue), ff, 0);
            this.link({ net: clkT.net }, ff, 1);
            if (reset) this.link({ net: reset.net }, ff, 2);
          });
        });
        proc.memWrites.forEach(mw => {
          const mnode = this.netSrc.get(mw.net) && this.netSrc.get(mw.net).node;
          if (!mnode) return;
          if (!mnode.ins.length) mnode.ins.push({ name: '▷', clock: true });
          const base = mnode.ins.length;
          mnode.ins.push({ name: 'we' }, { name: 'addr' }, { name: 'data' });
          this.pendingRefs.push(() => {
            if (base === 1) this.link({ net: clkT.net }, mnode, 0);
            this.link(this.expr(mw.cond), mnode, base); this.link(this.expr(mw.addr), mnode, base + 1); this.link(this.expr(mw.data), mnode, base + 2);
          });
        });
      });
      // continuous drivers (assign, always @*, gates, instance outputs)
      const byNet = new Map();
      d.drivers.filter(dr => isTop(dr.scope) && dr.kind !== 'port-in').forEach(dr => {
        if (!byNet.has(dr.target)) byNet.set(dr.target, []);
        byNet.get(dr.target).push(dr);
      });
      for (const [net, list] of byNet) {
        const full = list.length === 1 && list[0].lo === 0 && list[0].w === net.w;
        if (full) {
          const dr = list[0];
          if (dr.kind === 'port-out') { this.netSrc.set(net, this.instPin(dr)); continue; }
          this.pendingRefs.push(() => {
            const src = this.expr(dr.expr, net);
            this.netSrc.set(net, src);
            if (dr.latch) this.warn.push(`'${net.local}' זוכר את ערכו הקודם (latch) כי הוא לא מקבל ערך בכל הענפים של ה-always.`);
          });
          this.netSrc.set(net, { lazy: true, net });
        } else {
          // several partial drivers -> bus join
          const pieces = list.slice().sort((a, b) => b.lo - a.lo);
          const j = this.node('join', { label: net.local, w: net.w, ins: pieces.map(p => ({ name: p.w > 1 ? `[${p.lo + p.w - 1}:${p.lo}]` : `[${p.lo}]` })), outs: [{ name: '', net }] });
          this.netSrc.set(net, { node: j, pin: 0 });
          pieces.forEach((p, i) => this.pendingRefs.push(() => this.link(p.kind === 'port-out' ? this.instPin(p) : this.expr(p.expr), j, i)));
        }
      }
      // run deferred builds (they may resolve each other's net sources)
      for (let i = 0; i < this.pendingRefs.length; i++) this.pendingRefs[i]();
      // outputs
      d.outputs.forEach(n => { const o = this.node('out', { label: n.local, net: n, w: n.w, ins: [{ name: '' }], outs: [] }); this.link({ net: n }, o, 0); });
      // resolve net references
      this.edges.forEach(e => {
        if (e.src.net) {
          let s = this.netSrc.get(e.src.net);
          let guard = 0;
          // follow aliases (assign a = b;) until a real driver
          while (s && !s.node && s.net && guard++ < 100) { const nx = this.netSrc.get(s.net); if (nx === s) { s = null; break; } s = nx; }
          if (!s || !s.node) { s = this.undriven(e.src.net); }
          e.net = e.src.net; e.src = s;
        }
      });
      // name the wires that carry named nets
      for (const [net, s] of this.netSrc) if (s && s.node && !s.lazy) { const o = s.node.outs[s.pin]; if (o && !o.net) o.net = net; }
      this.edges = this.edges.filter(e => e.src && e.src.node);
      return this;
    }

    instPin(dr) {
      const inst = this.d.instances.find(i => i.path === dr.inst);
      if (!inst || !inst.box) return null;
      const outs = inst.pins.filter(p => p.dir !== 'input');
      const k = outs.findIndex(p => p.port === dr.port);
      return { node: inst.box, pin: Math.max(0, k) };
    }

    undriven(net) {
      if (!this.netSrc.get('undriven:' + net.name)) {
        const n = this.node('const', { label: net.kind === 'reg' ? 'x' : 'z', w: net.w, undriven: net, outs: [{ name: '', net }] });
        this.netSrc.set('undriven:' + net.name, { node: n, pin: 0 });
        this.warn.push(`'${net.local}' לא מחובר לשום מקור (ערך ${net.kind === 'reg' ? 'x' : 'z'}).`);
      }
      return this.netSrc.get('undriven:' + net.name);
    }

    // IR expression -> endpoint {node, pin}
    expr(ir, targetNet) {
      if (!ir) return null;
      ir = stripCast(ir);
      if (ir.op === 'ref') return { net: ir.net };
      if (this.memo.has(ir.id)) return this.memo.get(ir.id);
      const ep = this.exprNode(ir);
      this.memo.set(ir.id, ep);
      return ep;
    }

    exprNode(ir) {
      const mkN = (type, opts, args) => {
        const n = this.node(type, Object.assign({ ir, w: ir.w, ins: args.map((a, i) => ({ name: (opts.pinNames || [])[i] || '' })) }, opts));
        n.outs = [{ name: '', ir }];
        args.forEach((a, i) => this.link(this.expr(a), n, i));
        return { node: n, pin: 0 };
      };
      switch (ir.op) {
        case 'const': {
          const n = this.node('const', { ir, w: ir.w, label: constLabel(ir), outs: [{ name: '', ir }] });
          return { node: n, pin: 0 };
        }
        case 'un': {
          const a = stripCast(ir.a[0]);
          if (ir.name === '~' && a.op === 'bin' && ['&', '|', '^'].includes(a.name) && !this.memoHas(a)) {
            const ops = flatten(a, a.name);
            return mkN('gate', { g: { '&': 'nand', '|': 'nor', '^': 'xnor' }[a.name], bus: ir.w > 1 }, ops);
          }
          if (ir.name === '~' || ir.name === '!') return mkN('gate', { g: 'not', bus: ir.w > 1 && ir.name === '~', lbl: ir.name === '!' ? '!' : '' }, [ir.a[0]]);
          if (['&', '|', '^', '~&', '~|', '~^'].includes(ir.name)) return mkN('gate', { g: { '&': 'and', '|': 'or', '^': 'xor', '~&': 'nand', '~|': 'nor', '~^': 'xnor' }[ir.name], reduce: true }, [ir.a[0]]);
          if (ir.name === '-') return mkN('box', { label: '−x' }, [ir.a[0]]);
          return this.expr(ir.a[0]);
        }
        case 'bin': {
          if (GATE_OF[ir.name]) {
            const ops = flatten(ir, ir.name);
            return mkN('gate', { g: GATE_OF[ir.name], bus: ir.w > 1, logical: ir.name.length === 2 }, ops);
          }
          return mkN('box', { label: BOX_LABEL[ir.name] || ir.name, op: ir.name, pinNames: ir.name.startsWith('<<') || ir.name.startsWith('>>') ? ['', 'n'] : ['', ''] }, ir.a);
        }
        case 'cond':
          return mkN('mux', { pinNames: ['0', '1', 'sel'], sel: 2 }, [ir.a[2], ir.a[1], ir.a[0]]);
        case 'case': {
          const labels = ir.items.map(it => it.m.map(m => constLabel(stripCast(m))).join(','));
          const args = ir.items.map(it => it.v);
          if (ir.def) { labels.push('else'); args.push(ir.def); }
          labels.push('sel'); args.push(ir.a[0]);
          return mkN('mux', { pinNames: labels, sel: args.length - 1, caseKind: ir.kind }, args);
        }
        case 'sel': {
          const base = stripCast(ir.a[0]);
          if (ir.a[1]) return mkN('box', { label: `[i${ir.w > 1 ? '+:' + ir.w : ''}]`, pinNames: ['', 'i'], small: true }, [ir.a[0], ir.a[1]]);
          if (ir.internal && ir.lo === 0 && base.w === ir.w) return this.expr(ir.a[0]);
          if (base.op === 'ref') {
            const key = `slice:${base.net.name}:${ir.lo}:${ir.nw}`;
            if (this.memo.has(key)) return this.memo.get(key);
            const lbl = ir.srcIdx !== undefined ? `[${ir.srcIdx}]` : ir.srcMsb !== undefined ? `[${ir.srcMsb}:${ir.srcLsb}]` : (ir.nw > 1 ? `[${ir.lo + ir.nw - 1}:${ir.lo}]` : `[${ir.lo}]`);
            const ep = mkN('slice', { label: lbl }, [ir.a[0]]);
            this.memo.set(key, ep);
            return ep;
          }
          const label = ir.srcIdx !== undefined ? `[${ir.srcIdx}]` : ir.srcMsb !== undefined ? `[${ir.srcMsb}:${ir.srcLsb}]` : (ir.w > 1 ? `[${ir.lo + ir.w - 1}:${ir.lo}]` : `[${ir.lo}]`);
          return mkN('slice', { label }, [ir.a[0]]);
        }
        case 'concat': return mkN('join', { label: '{ }', pinNames: ir.a.map(() => '') }, ir.a);
        case 'repl': return mkN('box', { label: `{${ir.count}{}}`, small: true }, [ir.a[0]]);
        case 'memrd': return mkN('box', { label: `${ir.net.local}[ ]`, pinNames: ['mem', 'addr'], memrd: true }, [{ op: 'ref', net: ir.net, id: -1 }, ir.a[0]].map(x => x));
        case 'setbits': return mkN('box', { label: ir.a[2] ? '[i]←' : `[${ir.sw > 1 ? (ir.lo + ir.sw - 1) + ':' : ''}${ir.lo}]←`, pinNames: ['', 'v', 'i'], small: true }, ir.a);
        case 'sys': { const n = this.node('const', { ir, w: ir.w, label: ir.name, outs: [{ name: '', ir }] }); return { node: n, pin: 0 }; }
      }
      const n = this.node('box', { ir, w: ir.w, label: ir.op, outs: [{ name: '', ir }] });
      return { node: n, pin: 0 };
    }
    memoHas(ir) { return this.memo.has(ir.id); }
  }

  function stripCast(ir) { while (ir && ir.op === 'cast') ir = ir.a[0]; return ir; }
  function flatten(ir, op) {
    const out = [];
    (function f(n) { n = stripCast(n); if (n.op === 'bin' && n.name === op && n.w === ir.w && out.length < 8) { f(n.a[0]); f(n.a[1]); } else out.push(n); })(ir);
    return out;
  }
  function refNets(ir) { const s = new Set(); (function w(n) { if (!n) return; if (n.op === 'ref') s.add(n.net); (n.a || []).forEach(w); })(ir); return s; }
  function constLabel(ir) {
    if (!ir || ir.op !== 'const') return '?';
    if (ir.param) return ir.param;
    const v = ir.val; const s = window.VLog.fmt(v, 'd');
    if (ir.w === 1 || /[xz]/.test(s)) return s.length > 6 ? s.slice(0, 5) + '…' : s;
    return s;
  }

  // ---------------------------------------------------------------- layout
  const G = { padX: 26, padY: 18, gapMin: 34, track: 9, rowGap: 16, pinGap: 16 };

  function sizeNode(n) {
    const nIn = Math.max(1, n.ins.length), nOut = Math.max(1, n.outs.length);
    switch (n.type) {
      case 'in': case 'out': n.wd = Math.max(46, textW(n.label) + (n.w > 1 ? textW(`[${n.w - 1}:0]`, 6) : 0) + 22); n.ht = 24; break;
      case 'const': n.wd = Math.max(22, textW(n.label, 6.5) + 12); n.ht = 18; break;
      case 'gate': n.wd = n.g === 'not' || n.g === 'buf' ? 34 : 44; n.ht = Math.max(n.g === 'not' ? 26 : 32, nIn * G.pinGap + 4); break;
      case 'box': n.wd = Math.max(n.small ? 34 : 38, textW(n.label, 8) + 14); n.ht = Math.max(n.small ? 24 : 32, nIn * G.pinGap + 6); break;
      case 'slice': n.wd = Math.max(30, textW(n.label, 6.5) + 10); n.ht = 18; break;
      case 'join': n.wd = 12; n.ht = Math.max(24, nIn * 14 + 6); break;
      case 'mux': n.wd = 34 + Math.min(30, Math.max(...n.ins.map(p => textW(p.name, 6)))); n.ht = Math.max(44, nIn * G.pinGap + 12); break;
      case 'dff': n.wd = 64; n.ht = Math.max(58, nIn * 18 + 12); break;
      case 'mem': n.wd = Math.max(76, textW(n.label) + 26); n.ht = Math.max(48, nIn * 16 + 18); break;
      case 'inst': {
        const lw = Math.max(0, ...n.ins.map(p => textW(p.name, 6.5))), rw = Math.max(0, ...n.outs.map(p => textW(p.name, 6.5)));
        n.wd = Math.max(textW(n.sub, 7.5) + 20, textW(n.label, 7) + 20, lw + rw + 24); n.ht = Math.max(nIn, nOut) * 18 + 30; break;
      }
      default: n.wd = 40; n.ht = 30;
    }
  }

  function pinY(n, side, i) {
    const list = side === 'in' ? n.ins : n.outs; const k = list.length;
    if (n.type === 'inst') return n.y + 26 + i * 18 + 4;
    if (n.type === 'dff') return n.y + 18 + i * 18;
    if (n.type === 'mem' && side === 'in') return n.y + 22 + i * 16;
    if (n.type === 'mux' && side === 'in' && i === n.sel) return n.y + n.ht - 7;
    if (n.type === 'mux' && side === 'in') { const k2 = k - 1; return n.y + 10 + (k2 === 1 ? (n.ht - 24) / 2 : i * ((n.ht - 26) / Math.max(1, k2 - 1))); }
    return n.y + n.ht * (i + 1) / (k + 1);
  }

  function layout(graph) {
    const nodes = graph.nodes; const edges = graph.edges;
    nodes.forEach(sizeNode);
    const outE = new Map(), inE = new Map();
    nodes.forEach(n => { outE.set(n, []); inE.set(n, []); });
    edges.forEach(e => { outE.get(e.src.node).push(e); inE.get(e.dst).push(e); });
    // break cycles: edges leaving registers / memories never constrain layering; then DFS for remaining loops
    const seq = n => n.type === 'dff' || n.type === 'mem';
    edges.forEach(e => e.back = false);
    const state = new Map();
    const order = nodes.filter(n => n.type === 'in').concat(nodes.filter(n => n.type !== 'in'));
    const dfs = (n) => {
      state.set(n, 1);
      for (const e of outE.get(n)) {
        if (seq(n)) continue;
        const m = e.dst; const st = state.get(m);
        if (st === 1) e.back = true; else if (!st) dfs(m);
      }
      state.set(n, 2);
    };
    order.forEach(n => { if (!state.get(n)) dfs(n); });
    // longest-path layering
    const layer = new Map();
    const lay = (n, stack) => {
      if (layer.has(n)) return layer.get(n);
      if (stack.has(n)) return 0;
      stack.add(n);
      let L = 0;
      for (const e of inE.get(n)) {
        if (e.back || seq(e.src.node) && e.src.node !== n && isFeedback(e)) continue;
        L = Math.max(L, lay(e.src.node, stack) + 1);
      }
      stack.delete(n);
      if (n.type === 'in') L = 0;
      layer.set(n, L); return L;
    };
    function isFeedback(e) { return false; }
    nodes.forEach(n => lay(n, new Set()));
    // register outputs feeding logic that also feeds the register: mark as back edge
    edges.forEach(e => { if (!e.back && layer.get(e.src.node) >= layer.get(e.dst)) e.back = true; });
    // constants sit right before their first consumer; outputs in the last column
    nodes.filter(n => n.type === 'const').forEach(n => { const c = outE.get(n).map(e => layer.get(e.dst)); if (c.length) layer.set(n, Math.max(0, Math.min(...c) - 1)); });
    let maxL = 0; nodes.forEach(n => { if (n.type !== 'out') maxL = Math.max(maxL, layer.get(n)); });
    nodes.filter(n => n.type === 'out').forEach(n => layer.set(n, maxL + 1));
    edges.forEach(e => { e.back = layer.get(e.src.node) >= layer.get(e.dst); });
    const nL = maxL + 2;
    // dummy nodes for long forward edges
    const cols = Array.from({ length: nL }, () => []);
    nodes.forEach(n => cols[layer.get(n)].push(n));
    const segs = [];
    edges.forEach(e => {
      if (e.back) return;
      const a = layer.get(e.src.node), b = layer.get(e.dst);
      e.chain = [];
      for (let L = a + 1; L < b; L++) { const dmy = { type: 'dummy', ins: [{}], outs: [{}], wd: 0, ht: 6, edge: e, srcKey: e.src.node.id + ':' + e.src.pin }; cols[L].push(dmy); layer.set(dmy, L); e.chain.push(dmy); }
    });
    // share dummies for edges from the same source pin in the same column
    cols.forEach((col, L) => {
      const seen = new Map();
      for (let i = col.length - 1; i >= 0; i--) {
        const n = col[i]; if (n.type !== 'dummy') continue;
        if (seen.has(n.srcKey)) { const keep = seen.get(n.srcKey); n.edge.chain[n.edge.chain.indexOf(n)] = keep; col.splice(i, 1); }
        else seen.set(n.srcKey, n);
      }
    });
    // ordering: barycenter sweeps
    const pos = new Map(); cols.forEach(col => col.forEach((n, i) => pos.set(n, i)));
    const preds = new Map(), succs = new Map();
    const addPS = (a, b) => { if (!succs.has(a)) succs.set(a, []); if (!preds.has(b)) preds.set(b, []); succs.get(a).push(b); preds.get(b).push(a); };
    edges.forEach(e => { if (e.back) return; const path = [e.src.node, ...e.chain, e.dst]; for (let i = 0; i + 1 < path.length; i++) addPS(path[i], path[i + 1]); });
    for (let it = 0; it < 8; it++) {
      const down = it % 2 === 0;
      const range = down ? [...Array(nL).keys()].slice(1) : [...Array(nL).keys()].reverse().slice(1);
      for (const L of range) {
        const col = cols[L];
        const bc = new Map(col.map(n => { const nb = (down ? preds.get(n) : succs.get(n)) || []; return [n, nb.length ? nb.reduce((s, m) => s + pos.get(m), 0) / nb.length : pos.get(n)]; }));
        col.sort((a, b) => bc.get(a) - bc.get(b));
        col.forEach((n, i) => pos.set(n, i));
      }
    }
    // x positions; gap width depends on routing tracks (computed after y)
    // y positions: stack, then pull towards neighbours
    cols.forEach(col => { let y = G.padY; col.forEach(n => { n.y = y; y += n.ht + G.rowGap; }); });
    const centerOf = n => n.y + n.ht / 2;
    for (let it = 0; it < 12; it++) {
      const L0 = it % 2 ? nL - 1 : 0;
      for (let k = 0; k < nL; k++) {
        const L = it % 2 ? nL - 1 - k : k; const col = cols[L];
        const want = col.map(n => { const nb = [...(preds.get(n) || []), ...(succs.get(n) || [])]; return nb.length ? nb.reduce((s, m) => s + centerOf(m), 0) / nb.length - n.ht / 2 : n.y; });
        placeColumn(col, want);
      }
    }
    // routing tracks per gap: one vertical trunk per (source pin) per gap
    const gaps = Array.from({ length: nL }, () => new Map()); // gap after column L
    const pinXY = (n, side, i) => n.type === 'dummy' ? { x: side === 'in' ? n.x : n.x + n.wd, y: n.y + n.ht / 2 } : { x: side === 'in' ? n.x : n.x + n.wd, y: pinY(n, side, i) };
    // temporary x for routing calc
    const colW = cols.map(col => Math.max(10, ...col.map(n => n.wd)));
    edges.forEach(e => {
      if (e.back) return;
      const path = [e.src.node, ...e.chain, e.dst];
      for (let i = 0; i + 1 < path.length; i++) {
        const L = layer.get(path[i]); const key = e.src.node.id + ':' + e.src.pin;
        const g = gaps[L]; if (!g.has(key)) g.set(key, { key, ys: [], tr: 0, net: e.net });
        g.get(key).hop = g.get(key).hop || [];
      }
    });
    // compute vertical extents after y positions known (x not needed)
    edges.forEach(e => {
      if (e.back) return;
      const key = e.src.node.id + ':' + e.src.pin;
      const path = [e.src.node, ...e.chain, e.dst];
      for (let i = 0; i + 1 < path.length; i++) {
        const a = path[i], b = path[i + 1]; const L = layer.get(a);
        const ya = a.type === 'dummy' ? a.y + a.ht / 2 : (i === 0 ? pinY(a, 'out', e.src.pin) : a.y + a.ht / 2);
        const yb = b.type === 'dummy' ? b.y + b.ht / 2 : pinY(b, 'in', e.pin);
        const t = gaps[L].get(key); t.ys.push(ya, yb);
      }
    });
    // back-edge needs: one track in the source gap and one in the gap before the target
    const backs = edges.filter(e => e.back);
    backs.forEach((e, k) => {
      const La = layer.get(e.src.node), Lb = layer.get(e.dst);
      const key = 'b' + k;
      e.bkey = key;
      gaps[La].set(key + 's', { key: key + 's', ys: [pinY(e.src.node, 'out', e.src.pin)], back: true });
      if (Lb > 0) gaps[Lb - 1].set(key + 'd', { key: key + 'd', ys: [pinY(e.dst, 'in', e.pin)], back: true });
      else e.leftLane = true;
    });
    // interval coloring
    const maxY = Math.max(G.padY, ...[].concat(...cols).map(n => n.y + n.ht));
    const bottom = maxY + 18;
    backs.forEach((e, k) => { e.laneY = bottom + k * 8; gaps[layer.get(e.src.node)].get(e.bkey + 's').ys.push(e.laneY); const g = layer.get(e.dst) > 0 ? gaps[layer.get(e.dst) - 1].get(e.bkey + 'd') : null; if (g) g.ys.push(e.laneY); });
    const gapTracks = gaps.map(g => {
      const items = [...g.values()].map(t => ({ t, lo: Math.min(...t.ys), hi: Math.max(...t.ys) })).sort((a, b) => a.lo - b.lo);
      const ends = [];
      items.forEach(it => {
        let k = ends.findIndex(end => end < it.lo - 3);
        if (k < 0) { k = ends.length; ends.push(it.hi); } else ends[k] = it.hi;
        it.t.tr = k;
      });
      return ends.length;
    });
    // x positions
    let x = G.padX + (backs.some(e => e.leftLane) ? backs.filter(e => e.leftLane).length * G.track + 10 : 0);
    const colX = [];
    for (let L = 0; L < nL; L++) {
      colX[L] = x;
      cols[L].forEach(n => { n.x = x + (colW[L] - n.wd) / (n.type === 'out' || n.type === 'in' ? 1e9 : 2); if (n.type === 'dummy') { n.x = x; n.wd = colW[L]; } });
      x += colW[L] + Math.max(G.gapMin, (gapTracks[L] + 1) * G.track + 14);
    }
    const gapX = (L, tr) => colX[L] + colW[L] + 10 + tr * G.track;
    // wires
    const wires = [];
    edges.forEach(e => {
      const key = e.src.node.id + ':' + e.src.pin;
      const s = pinXY(e.src.node, 'out', e.src.pin);
      const t = { x: e.dst.x, y: pinY(e.dst, 'in', e.pin) };
      let pts;
      if (!e.back) {
        pts = [[s.x, s.y]];
        const path = [e.src.node, ...e.chain, e.dst];
        for (let i = 0; i + 1 < path.length; i++) {
          const a = path[i], b = path[i + 1]; const L = layer.get(a);
          const ya = i === 0 ? s.y : a.y + a.ht / 2;
          const yb = b === e.dst ? t.y : b.y + b.ht / 2;
          const gx = gapX(L, gaps[L].get(key).tr);
          if (i > 0) pts.push([a.x + a.wd, ya]);
          pts.push([gx, ya], [gx, yb]);
          pts.push([b === e.dst ? t.x : b.x, yb]);
        }
      } else {
        const La = layer.get(e.src.node), Lb = layer.get(e.dst);
        const gx1 = gapX(La, gaps[La].get(e.bkey + 's').tr);
        const gx2 = Lb > 0 ? gapX(Lb - 1, gaps[Lb - 1].get(e.bkey + 'd').tr) : G.padX - 6 - backs.filter(b => b.leftLane).indexOf(e) * G.track;
        pts = [[s.x, s.y], [gx1, s.y], [gx1, e.laneY], [gx2, e.laneY], [gx2, t.y], [t.x, t.y]];
      }
      wires.push({ e, pts: simplify(pts), key });
    });
    const width = x + G.padX;
    const height = Math.max(bottom + backs.length * 8 + 10, maxY + G.padY);
    return { nodes: [].concat(...cols).filter(n => n.type !== 'dummy'), wires, width, height };
  }

  // Closest positions to the wanted ones that keep order and spacing (isotonic regression, PAV)
  function placeColumn(col, want) {
    const c = []; let acc = 0;
    col.forEach(n => { c.push(acc); acc += n.ht + G.rowGap; });
    const target = want.map((w, i) => w - c[i]);
    const blocks = [];
    target.forEach((t, i) => {
      blocks.push({ sum: t, n: 1, start: i });
      while (blocks.length > 1 && blocks[blocks.length - 2].sum / blocks[blocks.length - 2].n > blocks[blocks.length - 1].sum / blocks[blocks.length - 1].n) {
        const b = blocks.pop(); const a = blocks[blocks.length - 1]; a.sum += b.sum; a.n += b.n;
      }
    });
    const z = [];
    blocks.forEach(b => { const m = Math.max(G.padY, b.sum / b.n); for (let k = 0; k < b.n; k++) z.push(m); });
    for (let i = 1; i < z.length; i++) z[i] = Math.max(z[i], z[i - 1]);
    col.forEach((n, i) => n.y = z[i] + c[i]);
  }

  function simplify(pts) {
    const out = [];
    pts.forEach(p => { const q = out[out.length - 1]; if (q && Math.abs(q[0] - p[0]) < 0.01 && Math.abs(q[1] - p[1]) < 0.01) return; out.push(p); });
    // drop collinear points
    for (let i = out.length - 2; i > 0; i--) { const a = out[i - 1], b = out[i], c = out[i + 1]; if ((a[0] === b[0] && b[0] === c[0]) || (a[1] === b[1] && b[1] === c[1])) out.splice(i, 1); }
    return out;
  }

  // ---------------------------------------------------------------- drawing
  function valClass(v) {
    if (!v) return 'cw-u';
    if (v.x) { const VL = window.VLog; const s = VL.fmt(v); return /z/.test(s) && !/x/.test(s) ? 'cw-z' : 'cw-x'; }
    if (v.w > 1) return 'cw-bus';
    return v.v ? 'cw-1' : 'cw-0';
  }
  function valText(v, radix) {
    if (!v) return '';
    const VL = window.VLog;
    if (v.x) { const s = VL.fmt(v); return /^[x]+$/.test(s) ? 'x' : /^[z]+$/.test(s) ? 'z' : s; }
    if (v.w === 1) return v.v.toString();
    return radix === 'h' ? '0x' + v.v.toString(16).toUpperCase() : radix === 'b' ? v.v.toString(2).padStart(v.w, '0') : v.v.toString(10);
  }

  function gateShape(n) {
    const x = n.x, y = n.y, w = n.wd, h = n.ht, g = n.g;
    const bubble = ['nand', 'nor', 'xnor', 'not'].includes(g);
    const bw = bubble ? 7 : 0; const bx = x + w - bw;
    let body = '';
    if (g === 'not' || g === 'buf') body = `<path d="M${x},${y} L${bx - 1},${y + h / 2} L${x},${y + h} Z" class="cg"/>`;
    else if (g === 'and' || g === 'nand') body = `<path d="M${x},${y} H${x + (bx - x) * 0.45} A${(bx - x) * 0.55},${h / 2} 0 0 1 ${x + (bx - x) * 0.45},${y + h} H${x} Z" class="cg"/>`;
    else { // or / nor / xor / xnor
      const k = (bx - x);
      body = `<path d="M${x},${y} Q${x + k * 0.55},${y} ${bx},${y + h / 2} Q${x + k * 0.55},${y + h} ${x},${y + h} Q${x + k * 0.28},${y + h / 2} ${x},${y} Z" class="cg"/>`;
      if (g === 'xor' || g === 'xnor') body += `<path d="M${x - 5},${y} Q${x - 5 + k * 0.28},${y + h / 2} ${x - 5},${y + h}" class="cg-line"/>`;
    }
    if (bubble) body += `<circle cx="${bx + 3}" cy="${y + h / 2}" r="3.2" class="cg"/>`;
    const tag = n.reduce ? `<text x="${x + w * 0.36}" y="${y + h / 2 + 4}" class="cg-txt">${{ and: '&', nand: '&', or: '|', nor: '|', xor: '^', xnor: '^' }[g]}</text>` : n.lbl ? `<text x="${x + 6}" y="${y + h / 2 + 4}" class="cg-txt">${n.lbl}</text>` : (n.bus ? `<text x="${x + w * 0.3}" y="${y + h / 2 + 4}" class="cg-sub">${n.w}</text>` : '');
    return body + tag;
  }

  function drawNode(n, sim, radix, interactive) {
    const v = n.outs[0] ? outValue(n, 0, sim) : null;
    let s = '';
    const pinLabels = (side) => (side === 'in' ? n.ins : n.outs).map((p, i) => p.name ? `<text x="${side === 'in' ? n.x + 4 : n.x + n.wd - 4}" y="${pinY(n, side, i) + 3.5}" class="cp-txt" text-anchor="${side === 'in' ? 'start' : 'end'}">${esc(p.name)}</text>` : '').join('');
    switch (n.type) {
      case 'in': {
        const vt = valText(v, radix);
        s += `<g class="cn-port cn-in${interactive ? ' cn-click' : ''}" data-in="${esc(n.label)}"><rect x="${n.x}" y="${n.y}" width="${n.wd}" height="${n.ht}" rx="12" class="cport ${valClass(v)}-port"/>`;
        s += `<text x="${n.x + 10}" y="${n.y + 16}" class="cport-txt">${esc(n.label)}${n.w > 1 ? `<tspan class="cport-w">[${n.w - 1}:0]</tspan>` : ''}</text></g>`;
        s += `<text x="${n.x + n.wd + 3}" y="${n.y - 3}" class="cval ${valClass(v)}-t">${esc(vt)}</text>`;
        return s;
      }
      case 'out': {
        const ov = sim ? sim.get(n.net) : null;
        s += `<rect x="${n.x}" y="${n.y}" width="${n.wd}" height="${n.ht}" rx="12" class="cport cport-out ${valClass(ov)}-port"/>`;
        s += `<text x="${n.x + 10}" y="${n.y + 16}" class="cport-txt">${esc(n.label)}${n.w > 1 ? `<tspan class="cport-w">[${n.w - 1}:0]</tspan>` : ''}</text>`;
        s += `<text x="${n.x + n.wd - 4}" y="${n.y - 3}" text-anchor="end" class="cval ${valClass(ov)}-t">${esc(valText(ov, radix))}</text>`;
        return s;
      }
      case 'const': return `<rect x="${n.x}" y="${n.y}" width="${n.wd}" height="${n.ht}" rx="4" class="cconst${n.undriven ? ' cconst-u' : ''}"/><text x="${n.x + n.wd / 2}" y="${n.y + 13}" text-anchor="middle" class="cconst-txt">${esc(n.label)}</text>`;
      case 'gate': return `<g class="cn-gate">${gateShape(n)}</g>`;
      case 'box': return `<rect x="${n.x}" y="${n.y}" width="${n.wd}" height="${n.ht}" rx="6" class="cbox"/><text x="${n.x + n.wd / 2}" y="${n.y + n.ht / 2 + 5}" text-anchor="middle" class="cbox-txt${n.small ? ' cbox-sm' : ''}">${esc(n.label)}</text>${pinLabels('in')}`;
      case 'slice': return `<rect x="${n.x}" y="${n.y}" width="${n.wd}" height="${n.ht}" rx="3" class="cslice"/><text x="${n.x + n.wd / 2}" y="${n.y + 13}" text-anchor="middle" class="cslice-txt">${esc(n.label)}</text>`;
      case 'join': return `<rect x="${n.x}" y="${n.y}" width="${n.wd}" height="${n.ht}" rx="3" class="cjoin"/>${n.ins.map((p, i) => p.name ? `<text x="${n.x - 2}" y="${pinY(n, 'in', i) - 3}" text-anchor="end" class="cp-txt">${esc(p.name)}</text>` : '').join('')}`;
      case 'mux': {
        const taken = n.ir ? n.ir.taken : undefined;
        s += `<path d="M${n.x},${n.y} L${n.x + n.wd},${n.y + 10} L${n.x + n.wd},${n.y + n.ht - 10} L${n.x},${n.y + n.ht} Z" class="cmux"/>`;
        s += `<text x="${n.x + n.wd - 4}" y="${n.y + n.ht / 2 + 4}" text-anchor="end" class="cmux-t">MUX</text>`;
        n.ins.forEach((p, i) => {
          const active = sim && (n.caseKind ? (i === n.sel ? false : (taken === i || (taken === -1 && p.name === 'else'))) : (i === 0 ? taken === 0 : i === 1 ? taken === 1 : false));
          s += `<text x="${n.x + 4}" y="${pinY(n, 'in', i) + 3.5}" class="cp-txt${active ? ' cp-active' : ''}${i === n.sel ? ' cp-sel' : ''}">${esc(p.name)}</text>`;
        });
        return s;
      }
      case 'dff': {
        s += `<rect x="${n.x}" y="${n.y}" width="${n.wd}" height="${n.ht}" rx="4" class="cff"/>`;
        s += `<text x="${n.x + n.wd / 2}" y="${n.y + n.ht + 12}" text-anchor="middle" class="cff-name">${esc(n.label)}${n.w > 1 ? ` [${n.w - 1}:0]` : ''}</text>`;
        n.ins.forEach((p, i) => {
          const y = pinY(n, 'in', i);
          if (p.clock) s += `<path d="M${n.x},${y - 5} L${n.x + 8},${y} L${n.x},${y + 5}" class="cff-clk"/>${n.edge === 'neg' ? `<circle cx="${n.x - 3}" cy="${y}" r="3" class="cff-clk"/>` : ''}`;
          else s += `<text x="${n.x + 5}" y="${y + 4}" class="cp-txt">${esc(p.name)}</text>`;
        });
        s += `<text x="${n.x + n.wd - 5}" y="${pinY(n, 'out', 0) + 4}" text-anchor="end" class="cp-txt">Q</text>`;
        if (n.reset) s += `<text x="${n.x + n.wd / 2}" y="${n.y + n.ht - 5}" text-anchor="middle" class="cff-rst">reset→${esc(window.VLog.fmt(n.reset.val, 'd'))}</text>`;
        return s;
      }
      case 'mem': {
        s += `<rect x="${n.x}" y="${n.y}" width="${n.wd}" height="${n.ht}" rx="4" class="cff"/><text x="${n.x + n.wd / 2}" y="${n.y + 14}" text-anchor="middle" class="cbox-txt cbox-sm">${esc(n.label)}[${n.net.mem.depth}]</text>`;
        n.ins.forEach((p, i) => { const y = pinY(n, 'in', i); s += p.clock ? `<path d="M${n.x},${y - 5} L${n.x + 8},${y} L${n.x},${y + 5}" class="cff-clk"/>` : `<text x="${n.x + 5}" y="${y + 4}" class="cp-txt">${esc(p.name)}</text>`; });
        return s;
      }
      case 'inst': {
        s += `<rect x="${n.x}" y="${n.y}" width="${n.wd}" height="${n.ht}" rx="6" class="cinst"/><rect x="${n.x}" y="${n.y}" width="${n.wd}" height="20" rx="6" class="cinst-h"/>`;
        s += `<text x="${n.x + n.wd / 2}" y="${n.y + 14}" text-anchor="middle" class="cinst-t">${esc(n.sub)}</text><text x="${n.x + n.wd / 2}" y="${n.y + n.ht + 12}" text-anchor="middle" class="cff-name">${esc(n.label)}</text>`;
        s += pinLabels('in') + pinLabels('out');
        return s;
      }
    }
    return `<rect x="${n.x}" y="${n.y}" width="${n.wd}" height="${n.ht}" class="cbox"/>`;
  }

  function outValue(n, pin, sim) {
    if (!sim) return null;
    const o = n.outs[pin] || {};
    if (n.type === 'in' || o.net && !o.ir && !(n.type === 'mem')) return o.net && !o.net.mem ? sim.get(o.net) : null;
    if (o.ir) return o.ir.last || null;
    if (n.type === 'const' && n.ir) return n.ir.val;
    return null;
  }

  // ---------------------------------------------------------------- component
  class CircuitRenderer {
    constructor(containerId) {
      this.container = typeof containerId === 'string' ? document.getElementById(containerId) : containerId;
      this.radix = 'd'; this.scale = 1; this.timer = null; this.tab = 'schematic';
    }

    clear(isCompileError = false) {
      this.stop();
      if (!this.container) return;
      this.container.innerHTML = isCompileError ? `<div class="circ-msg circ-err">⚠️ אי אפשר לשרטט את המעגל עד שהקוד יתקמפל</div>` : '';
    }

    stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }

    // code: the student's Verilog; opts.top: expected top module name
    render(userCode, opts) {
      opts = opts || {};
      if (window.SimHelpers && window.SimHelpers.normalizeSource) userCode = window.SimHelpers.normalizeSource(userCode);
      if (!this.container) return;
      this.stop();
      const VL = window.VLog;
      if (!VL) { this.container.innerHTML = ''; return; }
      let design;
      try {
        const deps = window.SimHelpers ? window.SimHelpers.getHelperDependencies(userCode) : [];
        design = VL.build([{ name: 'design.v', code: userCode }, ...deps.map(d => ({ name: d.name, code: d.code }))], { top: opts.top });
      } catch (e) {
        this.design = null;
        const line = e.line ? `שורה ${e.line}: ` : '';
        this.container.innerHTML = `<div class="circ-box"><div class="circ-head"><strong>מעגל חי</strong></div><div class="circ-msg circ-err" dir="auto">⚠️ ${esc(line + (e.message || e))}<div class="circ-sub">התרשים והסימולציה החיה יוצגו כשהקוד יהיה תקין.</div></div></div>`;
        return;
      }
      this.design = design;
      try {
        this.graph = new GraphBuilder(design).build();
        this.layout = layout(this.graph);
      } catch (e) {
        console.error(e);
        this.container.innerHTML = `<div class="circ-msg circ-err">⚠️ לא ניתן לשרטט את המעגל: ${esc(e.message)}</div>`;
        return;
      }
      this.resetSim();
      this.draw();
    }

    refresh() { if (this.sim && this.sim.refreshDisplay) this.sim.refreshDisplay(); }

    resetSim() {
      const VL = window.VLog; const d = this.design;
      this.sim = new VL.LiveSim(d);
      this.clk = d.clocks[0] || null;
      d.inputs.forEach(n => this.sim.setInput(n, 0n));
      this.sim.update();
      this.cycle = 0; this.history = [];
      this.record();
    }

    record() {
      if (!this.design) return;
      const snap = {}; [...this.design.inputs, ...this.design.outputs].forEach(n => snap[n.local] = this.sim.get(n));
      this.history.push(snap); if (this.history.length > 24) this.history.shift();
    }

    setInput(name, value) {
      const n = this.design.inputs.find(x => x.local === name); if (!n) return;
      this.sim.setInput(n, value); this.sim.update(); this.record(); this.draw();
    }

    tick() {
      if (!this.clk) return;
      this.sim.setInput(this.clk, 1n); this.sim.update();
      this.sim.setInput(this.clk, 0n); this.sim.update();
      this.cycle++; this.record(); this.draw();
    }

    draw() {
      this.refresh();
      const c = this.container; const d = this.design; const L = this.layout; const sim = this.sim; const radix = this.radix;
      const wires = L.wires.map(w => {
        const v = outValue(w.e.src.node, w.e.src.pin, sim);
        const cls = valClass(v);
        const pts = w.pts.map(p => p.join(',')).join(' ');
        const wide = v && v.w > 1 ? ' cw-wide' : '';
        const name = (w.e.src.node.outs[w.e.src.pin] || {}).net;
        const title = `${name ? name.local + ' = ' : ''}${valText(v, radix)}${v && v.w > 1 ? ` (${v.w} bit)` : ''}`;
        return `<polyline points="${pts}" class="cw ${cls}${wide}${w.e.back ? ' cw-back' : ''}"><title>${esc(title)}</title></polyline>`;
      }).join('');
      // junction dots where a trunk branches
      const dots = new Map();
      L.wires.forEach(w => { if (w.pts.length > 2) { const p = w.pts[1]; const k = w.key + '@' + p.join(','); dots.set(k, (dots.get(k) || 0) + 1); } });
      let dotSvg = '';
      L.wires.forEach(w => { if (w.pts.length > 2) { const p = w.pts[1]; const k = w.key + '@' + p.join(','); if (dots.get(k) > 1) { dotSvg += `<circle cx="${p[0]}" cy="${p[1]}" r="2.6" class="cdot ${valClass(outValue(w.e.src.node, w.e.src.pin, sim))}"/>`; dots.set(k, 0); } } });
      // net name + value labels at driver outputs (named internal wires)
      let labels = '';
      L.nodes.forEach(n => n.outs.forEach((o, i) => {
        if (n.type === 'in' || n.type === 'out' || n.type === 'const') return;
        const v = outValue(n, i, sim); const p = { x: n.x + n.wd, y: pinY(n, 'out', i) };
        const isPortNet = o.net && this.design.outputs.includes(o.net);
        const nm = o.net && !o.net.mem && !isPortNet && n.type !== 'dff' && n.type !== 'inst' ? o.net.local + ' ' : '';
        const t = valText(v, radix);
        if (!t && !nm) return;
        labels += `<text x="${p.x + 4}" y="${p.y - 4}" class="cval ${valClass(v)}-t">${esc(nm)}${nm ? '= ' : ''}${esc(t)}</text>`;
      }));
      const nodes = L.nodes.map(n => drawNode(n, sim, radix, true)).join('');
      const scale = this.scale;
      const isSeq = !!this.clk;
      const ins = d.inputs.filter(n => n !== this.clk);
      const warnings = [...(this.graph.warn || []), ...(d.warnings || []).map(w => `שורה ${w.line}: ${w.msg}`), ...(sim.oscillating ? ['המעגל לא מתייצב: יש לולאה צירופית (אות שתלוי בעצמו).'] : [])];
      const truth = !isSeq && !d.sequential && ins.reduce((s, n) => s + n.w, 0) <= 5 && ins.length > 0;
      c.innerHTML = `
        <div class="circ-box">
          <div class="circ-head">
            <strong>מעגל חי</strong><span class="circ-sub">נבנה מהקוד שכתבת · לחץ על כניסה כדי לשנות אותה</span>
            <span class="wave-spacer"></span>
            ${truth ? `<button data-a="tab" class="${this.tab === 'truth' ? 'on' : ''}">${this.tab === 'truth' ? 'תרשים' : 'טבלת אמת'}</button>` : ''}
            <button data-a="zin" title="Zoom in">+</button><button data-a="zout" title="Zoom out">−</button>
            <select data-a="radix"><option value="d"${radix === 'd' ? ' selected' : ''}>DEC</option><option value="h"${radix === 'h' ? ' selected' : ''}>HEX</option><option value="b"${radix === 'b' ? ' selected' : ''}>BIN</option></select>
          </div>
          <div class="circ-ctrl" dir="ltr">
            ${ins.map(n => n.w === 1
              ? `<button class="circ-in ${valClass(sim.get(n))}-port" data-tog="${esc(n.local)}">${esc(n.local)} = <b>${esc(valText(sim.get(n)))}</b></button>`
              : `<label class="circ-in circ-bus">${esc(n.local)}[${n.w - 1}:0] = <input type="number" min="0" max="${n.w <= 52 ? Math.pow(2, n.w) - 1 : ''}" value="${sim.get(n) && !sim.get(n).x ? sim.get(n).v.toString() : 0}" data-bus="${esc(n.local)}"></label>`).join('')}
            ${isSeq ? `<span class="circ-sep"></span><button class="circ-act" data-a="tick">⏱ מחזור שעון (${esc(this.clk.local)})</button><button class="circ-act" data-a="run">${this.timer ? '⏸ עצור' : '▶ הרץ'}</button><span class="circ-cyc">מחזור ${this.cycle}</span>` : ''}
            <button class="circ-act" data-a="reset" title="Restart the live simulation">⟲ התחל מחדש</button>
          </div>
          ${warnings.length ? `<div class="circ-warn" dir="auto">${warnings.map(w => `<div>⚠️ ${esc(w)}</div>`).join('')}</div>` : ''}
          ${this.tab === 'truth' && truth ? this.truthTable(ins) : `
          <div class="circ-scroll"><svg class="circ-svg" width="${L.width * scale}" height="${L.height * scale}" viewBox="0 0 ${L.width} ${L.height}">${wires}${dotSvg}${nodes}${labels}</svg></div>`}
          ${isSeq ? this.historyHtml() : ''}
          <div class="circ-legend"><span class="lg cw-1">1</span><span class="lg cw-0">0</span><span class="lg cw-bus">bus</span><span class="lg cw-x">x לא ידוע</span><span class="lg cw-z">z לא מחובר</span></div>
        </div>`;
      this.bind();
    }

    truthTable(ins) {
      const VL = window.VLog; const d = this.design; const outs = d.outputs;
      const bits = ins.reduce((s, n) => s + n.w, 0); const rows = [];
      const sim = new VL.LiveSim(d);
      for (let i = 0; i < (1 << bits); i++) {
        let off = bits; const vals = {};
        ins.forEach(n => { off -= n.w; const v = BigInt((i >> off) & ((1 << n.w) - 1)); vals[n.local] = v; sim.setInput(n, v); });
        sim.update();
        rows.push(`<tr>${ins.map(n => `<td>${vals[n.local]}</td>`).join('')}${outs.map(o => { const v = sim.get(o); return `<td class="res-you ${valClass(v)}-t">${esc(valText(v, this.radix))}</td>`; }).join('')}</tr>`);
      }
      return `<div class="res-scroll" dir="ltr"><table class="res-table"><thead><tr>${ins.map(n => `<th class="res-in">${esc(n.local)}</th>`).join('')}${outs.map(o => `<th class="res-out">${esc(o.local)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div><div class="res-foot">הטבלה מחושבת מהקוד הנוכחי שלך. לחץ "הרץ" כדי להשוות לפתרון.</div>`;
    }

    historyHtml() {
      const h = this.history; if (h.length < 2) return '';
      const d = this.design; const sigs = [...d.inputs, ...d.outputs];
      const cw = 26;
      const rows = sigs.map((n, r) => {
        const y = r * 22 + 4;
        let s = `<text x="0" y="${y + 13}" class="hist-name">${esc(n.local)}</text>`;
        h.forEach((snap, i) => {
          const v = snap[n.local]; const x = 70 + i * cw;
          if (n.w === 1 && v && !v.x) { const yy = v.v ? y + 3 : y + 15; s += `<line x1="${x}" y1="${yy}" x2="${x + cw}" y2="${yy}" class="hist-l ${v.v ? 'cw-1' : 'cw-0'}"/>`; const pv = i ? h[i - 1][n.local] : null; if (pv && !pv.x && pv.v !== v.v) s += `<line x1="${x}" y1="${y + 3}" x2="${x}" y2="${y + 15}" class="hist-l cw-1"/>`; }
          else { s += `<rect x="${x + 1}" y="${y + 2}" width="${cw - 2}" height="14" rx="3" class="hist-b ${valClass(v)}"/><text x="${x + cw / 2}" y="${y + 13}" text-anchor="middle" class="hist-v">${esc(valText(v, this.radix)).slice(0, 4)}</text>`; }
        });
        return s;
      }).join('');
      return `<div class="hist"><div class="circ-sub">היסטוריה (${h.length} מצבים אחרונים)</div><div class="res-scroll" dir="ltr"><svg width="${70 + h.length * cw + 4}" height="${sigs.length * 22 + 8}">${rows}</svg></div></div>`;
    }

    bind() {
      const c = this.container;
      c.querySelectorAll('[data-tog]').forEach(b => b.onclick = () => { const n = b.getAttribute('data-tog'); const cur = this.sim.get(n); this.setInput(n, cur && !cur.x && cur.v ? 0n : 1n); });
      c.querySelectorAll('[data-in]').forEach(g => g.onclick = () => {
        const n = g.getAttribute('data-in'); const net = this.design.inputs.find(x => x.local === n);
        if (!net) return;
        if (net === this.clk) { this.tick(); return; }
        if (net.w === 1) { const cur = this.sim.get(net); this.setInput(n, cur && !cur.x && cur.v ? 0n : 1n); }
        else { const inp = c.querySelector(`[data-bus="${CSS.escape(n)}"]`); if (inp) { inp.focus(); inp.select(); } }
      });
      c.querySelectorAll('[data-bus]').forEach(inp => inp.onchange = () => {
        const n = inp.getAttribute('data-bus'); const net = this.design.inputs.find(x => x.local === n);
        let v; try { v = BigInt(inp.value || '0'); } catch (e) { v = 0n; }
        if (v < 0n) v = 0n;
        v &= (1n << BigInt(net.w)) - 1n;
        this.setInput(n, v);
      });
      const on = (a, f) => { const el = c.querySelector(`[data-a="${a}"]`); if (el) el[el.tagName === 'SELECT' ? 'onchange' : 'onclick'] = f; };
      on('tick', () => this.tick());
      on('run', () => { if (this.timer) this.stop(); else this.timer = setInterval(() => { if (!document.body.contains(this.container)) { this.stop(); return; } this.tick(); }, 700); this.draw(); });
      on('reset', () => { this.stop(); this.resetSim(); this.draw(); });
      on('zin', () => { this.scale = Math.min(3, this.scale * 1.25); this.draw(); });
      on('zout', () => { this.scale = Math.max(0.4, this.scale / 1.25); this.draw(); });
      on('radix', (e) => { this.radix = e.target.value; this.draw(); });
      on('tab', () => { this.tab = this.tab === 'truth' ? 'schematic' : 'truth'; this.draw(); });
    }
  }

  window.CircuitRenderer = CircuitRenderer;
  window.CircuitInternals = { GraphBuilder, layout };
})();
