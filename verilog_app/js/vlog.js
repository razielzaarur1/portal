/* ==========================================================================
   VeriLearn in-browser Verilog front end (vlog.js)
     - Lexer + parser for the synthesizable Verilog subset used in the course
     - Elaboration: parameters, generate-for, functions, instances (flattened)
     - Synthesis of always blocks into mux / register netlists
     - 4-state (0/1/x/z) event-driven evaluator used by the live schematic
   The graded result always comes from Icarus Verilog (WASM); this engine powers
   the schematic and the interactive "live" simulation.
   ========================================================================== */
(function (global) {
  'use strict';

  // ------------------------------------------------------------------ values
  const MASKS = [];
  const mask = w => MASKS[w] || (MASKS[w] = (1n << BigInt(w)) - 1n);
  // A value is {w, v, x}: x marks unknown bits; for those, v=1 means z, v=0 means x.
  const val = (w, v = 0n, x = 0n) => ({ w, v: v & mask(w), x: x & mask(w) });
  const allX = w => val(w, 0n, mask(w));
  const allZ = w => val(w, mask(w), mask(w));
  const known = a => a.x === 0n;
  const kv = a => a.v & ~a.x;               // known-value bits (x bits read as 0)
  const bit = (a, i) => ((a.x >> BigInt(i)) & 1n) ? ((a.v >> BigInt(i)) & 1n ? 'z' : 'x') : ((a.v >> BigInt(i)) & 1n ? '1' : '0');

  function resize(a, w, signed) {
    if (a.w === w) return a;
    if (w < a.w) return val(w, a.v, a.x);
    let v = a.v, x = a.x;
    if (signed && a.w > 0) {
      const sb = BigInt(a.w - 1);
      const ext = mask(w) & ~mask(a.w);
      if ((x >> sb) & 1n) { x |= ext; }
      else if ((v >> sb) & 1n) { v |= ext; }
    }
    return { w, v, x };
  }
  const toSigned = (n, w) => (n >> BigInt(w - 1)) & 1n ? n - (1n << BigInt(w)) : n;

  function fmt(a, radix) {
    if (!a) return '';
    if (a.x) {
      if (a.w === 1) return bit(a, 0);
      if ((a.x & mask(a.w)) === mask(a.w)) return (a.v === mask(a.w)) ? 'z' : 'x';
      let s = ''; for (let i = a.w - 1; i >= 0; i--) s += bit(a, i);
      return s;
    }
    if (radix === 'b' || a.w === 1) return a.w === 1 ? a.v.toString() : a.v.toString(2).padStart(a.w, '0');
    if (radix === 'h') return a.v.toString(16).toUpperCase();
    return a.v.toString(10);
  }

  // Parse an Icarus %b string (0/1/x/z) into a value
  function fromBin(s) {
    const w = s.length; let v = 0n, x = 0n;
    for (let i = 0; i < w; i++) {
      const c = s[w - 1 - i].toLowerCase(); const b = 1n << BigInt(i);
      if (c === '1') v |= b; else if (c === 'x') x |= b; else if (c === 'z') { x |= b; v |= b; }
    }
    return { w, v, x };
  }

  // ------------------------------------------------------------------ lexer
  class VError extends Error { constructor(msg, line, file) { super(msg); this.line = line; this.file = file; } }

  const OPS = ['<<<', '>>>', '===', '!==', '==', '!=', '<=', '>=', '&&', '||', '~&', '~|', '~^', '^~', '<<', '>>', '**', '+:', '-:', '->', '::',
    '(', ')', '[', ']', '{', '}', ';', ',', ':', '?', '=', '<', '>', '+', '-', '*', '/', '%', '&', '|', '^', '~', '!', '.', '#', '@', '\''];

  function lex(src, file) {
    const toks = []; let i = 0, line = 1; const n = src.length;
    while (i < n) {
      const c = src[i];
      if (c === '\n') { line++; i++; continue; }
      if (c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v' || c === ' ') { i++; continue; }
      if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
      if (c === '/' && src[i + 1] === '*') {
        i += 2; while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] === '\n') line++; i++; }
        i += 2; continue;
      }
      if (c === '(' && src[i + 1] === '*' && src[i + 2] !== ')') { // attribute (* ... *)
        const j = src.indexOf('*)', i + 2);
        if (j > 0 && !/[;]/.test(src.slice(i, j))) { for (let k = i; k < j; k++) if (src[k] === '\n') line++; i = j + 2; continue; }
      }
      if (c === '`') { // compiler directive: skip the whole line (timescale, default_nettype, ...)
        const m = /^`(\w+)/.exec(src.slice(i, i + 40));
        const name = m ? m[1] : '';
        if (['timescale', 'default_nettype', 'resetall', 'celldefine', 'endcelldefine', 'include', 'define', 'undef', 'ifdef', 'ifndef', 'else', 'endif'].includes(name)) {
          while (i < n && src[i] !== '\n') i++; continue;
        }
        throw new VError(`Unsupported compiler directive \`${name}`, line, file);
      }
      if (c === '"') {
        let j = i + 1; while (j < n && src[j] !== '"' && src[j] !== '\n') { if (src[j] === '\\') j++; j++; }
        toks.push({ t: 'str', v: src.slice(i + 1, j), line }); i = j + 1; continue;
      }
      // numbers: [size]'[s]base digits | decimal
      let m = /^(\d[\d_]*)?\s*'\s*([sS]?)([bBoOdDhH])\s*([0-9a-fA-FxXzZ?_]+)/.exec(src.slice(i, i + 200));
      if (m && (m[1] !== undefined || src[i] === '\'')) {
        toks.push({ t: 'num', size: m[1] ? parseInt(m[1].replace(/_/g, ''), 10) : null, signed: !!m[2], base: m[3].toLowerCase(), digits: m[4].replace(/_/g, ''), line });
        i += m[0].length; continue;
      }
      if (c === '\'' && /[01xXzZ]/.test(src[i + 1] || '') && !/\w/.test(src[i + 2] || '')) { // SV '0 '1 'x
        toks.push({ t: 'num', size: null, signed: false, base: 'fill', digits: src[i + 1].toLowerCase(), line }); i += 2; continue;
      }
      m = /^\d[\d_]*(\.\d+)?([eE][+-]?\d+)?/.exec(src.slice(i, i + 64));
      if (m) { toks.push({ t: 'num', size: null, signed: true, base: m[1] || m[2] ? 'real' : 'd', digits: m[0].replace(/_/g, ''), line }); i += m[0].length; continue; }
      m = /^[A-Za-z_][\w$]*/.exec(src.slice(i, i + 256));
      if (m) { toks.push({ t: 'id', v: m[0], line }); i += m[0].length; continue; }
      m = /^\$[A-Za-z_][\w$]*/.exec(src.slice(i, i + 256));
      if (m) { toks.push({ t: 'sys', v: m[0], line }); i += m[0].length; continue; }
      m = /^\\\S+/.exec(src.slice(i, i + 256)); // escaped identifier
      if (m) { toks.push({ t: 'id', v: m[0].slice(1), line }); i += m[0].length; continue; }
      const op = OPS.find(o => src.startsWith(o, i));
      if (op) { toks.push({ t: 'op', v: op, line }); i += op.length; continue; }
      throw new VError(`Unexpected character '${c}'`, line, file);
    }
    toks.push({ t: 'eof', v: '<end of file>', line });
    return toks;
  }

  function numValue(tok) {
    const sized = tok.size != null;
    const w = sized ? Math.max(1, tok.size) : 32;
    if (tok.base === 'real') return { w: 32, v: BigInt(Math.trunc(parseFloat(tok.digits)) >>> 0), x: 0n, signed: true, sized: false };
    if (tok.base === 'fill') {
      const d = tok.digits; return { w: 1, v: d === '1' || d === 'z' ? 1n : 0n, x: d === 'x' || d === 'z' ? 1n : 0n, signed: false, sized: false, fill: true };
    }
    if (tok.base === 'd') {
      const d = tok.digits.toLowerCase();
      if (/^[xz?]+$/.test(d)) return { ...(d[0] === 'x' ? allX(w) : allZ(w)), signed: tok.signed, sized };
      const big = BigInt(d);
      return { w: sized ? w : Math.max(32, big.toString(2).length + 1), v: big & mask(sized ? w : Math.max(32, big.toString(2).length + 1)), x: 0n, signed: tok.signed, sized };
    }
    const bits = { b: 1, o: 3, h: 4 }[tok.base];
    let v = 0n, x = 0n;
    for (const ch of tok.digits.toLowerCase()) {
      v <<= BigInt(bits); x <<= BigInt(bits);
      if (ch === 'x') x |= mask(bits);
      else if (ch === 'z' || ch === '?') { x |= mask(bits); v |= mask(bits); }
      else v |= BigInt(parseInt(ch, 16));
    }
    const digitsW = tok.digits.length * bits;
    let width = sized ? w : Math.max(32, digitsW);
    // left-extend x/z when the leading digit is x/z
    const lead = tok.digits[0].toLowerCase();
    if (width > digitsW && (lead === 'x' || lead === 'z' || lead === '?')) {
      const ext = mask(width) & ~mask(digitsW);
      x |= ext; if (lead !== 'x') v |= ext;
    }
    return { w: width, v: v & mask(width), x: x & mask(width), signed: tok.signed, sized };
  }

  // ------------------------------------------------------------------ parser
  const KEYWORDS = new Set(['module', 'endmodule', 'input', 'output', 'inout', 'wire', 'reg', 'logic', 'integer', 'genvar', 'parameter', 'localparam',
    'assign', 'always', 'always_comb', 'always_ff', 'always_latch', 'initial', 'begin', 'end', 'if', 'else', 'case', 'casez', 'casex', 'endcase', 'default',
    'for', 'while', 'repeat', 'forever', 'generate', 'endgenerate', 'function', 'endfunction', 'task', 'endtask', 'posedge', 'negedge', 'or',
    'signed', 'unsigned', 'tri', 'supply0', 'supply1', 'automatic', 'fork', 'join', 'bit', 'int', 'real', 'time']);
  const GATES = new Set(['and', 'or', 'xor', 'nand', 'nor', 'xnor', 'not', 'buf']);

  class Parser {
    constructor(toks, file) { this.t = toks; this.p = 0; this.file = file; }
    get cur() { return this.t[this.p]; }
    peek(k = 1) { return this.t[Math.min(this.p + k, this.t.length - 1)]; }
    err(msg, tok) { throw new VError(msg, (tok || this.cur).line, this.file); }
    is(v) { const c = this.cur; return (c.t === 'op' || c.t === 'id') && c.v === v; }
    accept(v) { if (this.is(v)) { return this.t[this.p++]; } return null; }
    expect(v) {
      if (this.is(v)) return this.t[this.p++];
      const c = this.cur;
      this.err(`Expected '${v}' but found '${c.t === 'num' ? 'number' : c.v}'`, v === ';' && this.p > 0 ? this.t[this.p - 1] : c);
    }
    ident() {
      const c = this.cur;
      if (c.t !== 'id' || KEYWORDS.has(c.v)) this.err(`Expected an identifier but found '${c.t === 'num' ? 'number' : c.v}'`);
      this.p++; return c.v;
    }

    parseFile() {
      const mods = [];
      while (this.cur.t !== 'eof') {
        if (this.accept(';')) continue;
        if (this.is('module') || this.is('macromodule')) mods.push(this.parseModule());
        else this.err(`Expected 'module' but found '${this.cur.v}'`);
      }
      return mods;
    }

    parseModule() {
      const startTok = this.cur; this.p++;
      const mod = { name: this.ident(), line: startTok.line, file: this.file, params: [], ports: [], portOrder: [], items: [] };
      if (this.accept('#')) {
        this.expect('(');
        if (!this.is(')')) {
          let kind = 'parameter';
          do {
            if (this.accept('parameter')) kind = 'parameter'; else if (this.accept('localparam')) kind = 'localparam';
            this.skipTypeWords();
            const range = this.optRange();
            const name = this.ident(); this.expect('=');
            mod.params.push({ name, expr: this.expr(), local: kind === 'localparam', range, line: this.t[this.p - 1].line });
          } while (this.accept(','));
        }
        this.expect(')');
      }
      if (this.accept('(')) {
        if (!this.is(')')) {
          let last = null;
          do {
            if (this.is('input') || this.is('output') || this.is('inout')) {
              last = this.parsePortDeclHead();
              const name = this.ident();
              const unpacked = this.optRange();
              const init = this.accept('=') ? this.expr() : null;
              mod.items.push({ k: 'decl', kind: last.dir, net: last.net, signed: last.signed, range: last.range, names: [{ name, unpacked, init, line: this.t[this.p - 1].line }], line: this.t[this.p - 1].line });
              mod.portOrder.push(name);
            } else if (last && this.cur.t === 'id' && !this.is('.')) {
              const name = this.ident();
              const init = this.accept('=') ? this.expr() : null;
              mod.items.push({ k: 'decl', kind: last.dir, net: last.net, signed: last.signed, range: last.range, names: [{ name, init, line: this.t[this.p - 1].line }], line: this.t[this.p - 1].line });
              mod.portOrder.push(name);
            } else {
              mod.portOrder.push(this.ident());
            }
          } while (this.accept(','));
        }
        this.expect(')');
      }
      this.expect(';');
      while (!this.is('endmodule')) {
        if (this.cur.t === 'eof') this.err(`Missing 'endmodule' for module '${mod.name}'`);
        this.parseItem(mod.items, mod);
      }
      this.p++;
      return mod;
    }

    skipTypeWords() { for (; ;) { if (this.accept('signed') || this.accept('unsigned') || this.accept('wire') || this.accept('reg') || this.accept('logic') || this.accept('bit') || this.accept('integer')) continue; break; } }

    parsePortDeclHead() {
      const dir = this.cur.v; this.p++;
      let net = null, signed = false;
      for (; ;) {
        if (this.is('wire') || this.is('reg') || this.is('logic') || this.is('tri') || this.is('bit')) { net = this.cur.v === 'logic' || this.cur.v === 'bit' ? 'reg' : this.cur.v === 'tri' ? 'wire' : this.cur.v; this.p++; continue; }
        if (this.accept('signed')) { signed = true; continue; }
        if (this.accept('unsigned')) continue;
        if (this.is('integer')) { this.p++; net = 'reg'; signed = true; return { dir, net, signed, range: { msb: { k: 'num', tok: { size: null, base: 'd', digits: '31', signed: true } }, lsb: { k: 'num', tok: { size: null, base: 'd', digits: '0', signed: true } } } }; }
        break;
      }
      return { dir, net, signed, range: this.optRange() };
    }

    optRange() {
      if (!this.is('[')) return null;
      this.p++;
      const msb = this.expr();
      if (this.accept(']')) return { msb, lsb: null, single: true }; // [N] (SV unpacked size)
      this.expect(':'); const lsb = this.expr(); this.expect(']');
      return { msb, lsb };
    }

    parseItem(items, mod) {
      const c = this.cur; const line = c.line;
      if (c.t !== 'id') {
        if (this.accept(';')) return;
        this.err(`Unexpected '${c.v}' in module body`);
      }
      switch (c.v) {
        case 'input': case 'output': case 'inout': {
          const h = this.parsePortDeclHead();
          const names = this.nameList(true);
          items.push({ k: 'decl', kind: h.dir, net: h.net, signed: h.signed, range: h.range, names, line });
          this.expect(';'); return;
        }
        case 'wire': case 'reg': case 'logic': case 'tri': case 'supply0': case 'supply1': case 'bit': {
          this.p++; let signed = false;
          for (; ;) { if (this.accept('signed')) signed = true; else if (this.accept('unsigned') || this.accept('wire') || this.accept('reg') || this.accept('logic')) { } else break; }
          const range = this.optRange();
          const names = this.nameList(true);
          const kind = c.v === 'reg' || c.v === 'logic' || c.v === 'bit' ? 'reg' : 'wire';
          items.push({ k: 'decl', kind, signed, range, names, line, supply: c.v.startsWith('supply') ? c.v : null });
          this.expect(';'); return;
        }
        case 'integer': case 'int': case 'time': case 'real': {
          this.p++; const names = this.nameList(true);
          items.push({ k: 'decl', kind: 'reg', signed: c.v !== 'time', range: { msb: numAst(c.v === 'time' ? 63 : 31), lsb: numAst(0) }, names, line, integer: true });
          this.expect(';'); return;
        }
        case 'genvar': { this.p++; const names = this.nameList(false); items.push({ k: 'genvar', names, line }); this.expect(';'); return; }
        case 'parameter': case 'localparam': {
          this.p++; this.skipTypeWords(); const range = this.optRange();
          do { const name = this.ident(); this.expect('='); items.push({ k: 'param', name, expr: this.expr(), local: c.v === 'localparam', range, line }); } while (this.accept(','));
          this.expect(';'); return;
        }
        case 'assign': {
          this.p++;
          if (this.accept('#')) this.delayValue();
          do { const lhs = this.lvalue(); this.expect('='); const rhs = this.expr(); items.push({ k: 'assign', lhs, rhs, line }); } while (this.accept(','));
          this.expect(';'); return;
        }
        case 'always': case 'always_comb': case 'always_ff': case 'always_latch': {
          this.p++;
          let sens = null;
          if (c.v === 'always_comb' || c.v === 'always_latch') sens = '*';
          else if (this.accept('@')) sens = this.sensitivity();
          const body = this.stmt();
          items.push({ k: 'always', sens, body, line, kw: c.v });
          return;
        }
        case 'initial': { this.p++; items.push({ k: 'initial', body: this.stmt(), line }); return; }
        case 'generate': { this.p++; while (!this.is('endgenerate')) { if (this.cur.t === 'eof') this.err("Missing 'endgenerate'"); this.parseItem(items, mod); } this.p++; return; }
        case 'for': { items.push(this.genFor()); return; }
        case 'if': { items.push(this.genIf()); return; }
        case 'begin': {
          this.p++; let label = null; if (this.accept(':')) label = this.ident();
          const sub = []; while (!this.is('end')) { if (this.cur.t === 'eof') this.err("Missing 'end'"); this.parseItem(sub, mod); }
          this.p++; if (this.accept(':')) this.ident();
          items.push({ k: 'genblock', label, items: sub, line }); return;
        }
        case 'function': { items.push(this.parseFunction()); return; }
        case 'task': { items.push(this.parseTask()); return; }
        case 'defparam': this.err('defparam is not supported');
      }
      if (GATES.has(c.v)) { this.parseGate(items); return; }
      // module instance: modname [#(...)] inst (...);
      if (this.peek().t === 'id' || (this.peek().t === 'op' && this.peek().v === '#')) { this.parseInstance(items); return; }
      if (this.peek().t === 'op' && (this.peek().v === '=' || this.peek().v === '<=' || this.peek().v === '[')) {
        this.err(`Statement outside of a procedural block. Use 'assign ${c.v} = ...;' or put it inside 'always'`);
      }
      this.err(`Unexpected '${c.v}' in module body`);
    }

    nameList(allowInit) {
      const out = [];
      do {
        const line = this.cur.line; const name = this.ident();
        const unpacked = this.optRange();
        let init = null;
        if (allowInit && this.accept('=')) init = this.expr();
        out.push({ name, unpacked, init, line });
      } while (this.accept(','));
      return out;
    }

    delayValue() {
      if (this.accept('(')) { this.expr(); while (this.accept(',') || this.accept(':')) this.expr(); this.expect(')'); return; }
      this.p++;
    }

    sensitivity() {
      if (this.accept('*')) return '*';
      this.expect('(');
      if (this.accept('*')) { this.expect(')'); return '*'; }
      const list = [];
      do {
        let edge = null;
        if (this.accept('posedge')) edge = 'pos'; else if (this.accept('negedge')) edge = 'neg';
        list.push({ edge, e: this.expr(), line: this.cur.line });
      } while (this.accept('or') || this.accept(','));
      this.expect(')');
      return list;
    }

    genFor() {
      const line = this.cur.line; this.p++; this.expect('(');
      this.accept('genvar');
      const v = this.ident(); this.expect('='); const init = this.expr(); this.expect(';');
      const cond = this.expr(); this.expect(';');
      const v2 = this.ident(); let step;
      if (this.accept('=')) step = this.expr();
      else if (this.accept('+')) { this.expect('+'); step = { k: 'bin', op: '+', a: { k: 'id', name: v2 }, b: numAst(1) }; }
      else if (this.accept('-')) { this.expect('-'); step = { k: 'bin', op: '-', a: { k: 'id', name: v2 }, b: numAst(1) }; }
      else this.err('Expected loop step');
      this.expect(')');
      let label = null; let items = [];
      if (this.accept('begin')) {
        if (this.accept(':')) label = this.ident();
        while (!this.is('end')) { if (this.cur.t === 'eof') this.err("Missing 'end'"); this.parseItem(items, null); }
        this.p++; if (this.accept(':')) this.ident();
      } else this.parseItem(items, null);
      return { k: 'genfor', v, init, cond, step, label, items, line };
    }

    genIf() {
      const line = this.cur.line; this.p++; this.expect('('); const cond = this.expr(); this.expect(')');
      const block = () => {
        const items = [];
        if (this.accept('begin')) { if (this.accept(':')) this.ident(); while (!this.is('end')) this.parseItem(items, null); this.p++; if (this.accept(':')) this.ident(); }
        else this.parseItem(items, null);
        return items;
      };
      const then = block(); let els = [];
      if (this.accept('else')) els = this.is('if') ? [this.genIf()] : block();
      return { k: 'genif', cond, then, els, line };
    }

    parseFunction() {
      const line = this.cur.line; this.p++; this.accept('automatic');
      let signed = false; if (this.accept('signed')) signed = true;
      if (this.accept('integer')) { /* integer return */ }
      this.accept('reg'); this.accept('logic');
      const range = this.optRange();
      const name = this.ident();
      const args = []; const decls = [];
      if (this.accept('(')) {
        if (!this.is(')')) {
          let last = null;
          do {
            if (this.is('input')) last = this.parsePortDeclHead();
            const an = this.ident();
            args.push(an); decls.push({ k: 'decl', kind: 'reg', signed: last ? last.signed : false, range: last ? last.range : null, names: [{ name: an }], line });
          } while (this.accept(','));
        }
        this.expect(')');
      }
      this.expect(';');
      const body = [];
      while (!this.is('endfunction')) {
        if (this.cur.t === 'eof') this.err("Missing 'endfunction'");
        if (this.is('input')) { const h = this.parsePortDeclHead(); const names = this.nameList(false); names.forEach(n => args.push(n.name)); decls.push({ k: 'decl', kind: 'reg', signed: h.signed, range: h.range, names, line }); this.expect(';'); continue; }
        if (this.is('reg') || this.is('integer') || this.is('logic')) {
          const isInt = this.is('integer'); this.p++; let sg = isInt; if (this.accept('signed')) sg = true;
          const range = isInt ? { msb: numAst(31), lsb: numAst(0) } : this.optRange();
          decls.push({ k: 'decl', kind: 'reg', signed: sg, range, names: this.nameList(false), line }); this.expect(';'); continue;
        }
        if (this.is('parameter') || this.is('localparam')) { this.parseItem(decls, null); continue; }
        body.push(this.stmt());
      }
      this.p++; if (this.accept(':')) this.ident();
      return { k: 'function', name, range, signed, args, decls, body: { k: 'block', stmts: body }, line };
    }

    parseTask() {
      const line = this.cur.line; this.p++; this.accept('automatic'); const name = this.ident();
      let depth = 0;
      while (!(this.is('endtask') && depth === 0)) { if (this.cur.t === 'eof') this.err("Missing 'endtask'"); this.p++; }
      this.p++;
      return { k: 'task', name, line };
    }

    parseGate(items) {
      const line = this.cur.line; const g = this.cur.v; this.p++;
      if (this.accept('#')) this.delayValue();
      do {
        let inst = null; if (this.cur.t === 'id') inst = this.ident();
        this.optRange();
        this.expect('('); const terms = [];
        do { terms.push(this.expr()); } while (this.accept(','));
        this.expect(')');
        if (terms.length < 2) this.err(`Gate '${g}' needs an output and at least one input`);
        items.push({ k: 'gate', g, inst, out: terms[0], ins: terms.slice(1), line });
      } while (this.accept(','));
      this.expect(';');
    }

    parseInstance(items) {
      const line = this.cur.line; const mod = this.ident();
      let params = null;
      if (this.accept('#')) {
        params = []; this.expect('(');
        if (!this.is(')')) do {
          if (this.accept('.')) { const n = this.ident(); this.expect('('); const e = this.is(')') ? null : this.expr(); this.expect(')'); params.push({ name: n, e }); }
          else params.push({ name: null, e: this.expr() });
        } while (this.accept(','));
        this.expect(')');
      }
      if (!this.mods && this.peek().t === 'op' && this.peek().v !== '(' && this.cur.t === 'id' && !params) {
        this.err(`Unknown keyword or module '${mod}' (typo? e.g. 'assign', 'wire', 'reg')`, this.t[this.p - 1]);
      }
      do {
        const name = this.ident();
        if (!this.is('(') && !this.is('[')) this.err(`Unknown keyword or module '${mod}' (typo? e.g. 'assign', 'wire', 'reg')`, this.t[this.p - 2]);
        const arr = this.optRange();
        if (arr) this.err('Instance arrays are not supported in the live schematic');
        this.expect('(');
        const conns = [];
        if (!this.is(')')) do {
          if (this.accept('.')) {
            if (this.accept('*')) { conns.push({ wildcard: true }); continue; }
            const port = this.ident();
            if (this.accept('(')) { const e = this.is(')') ? null : this.expr(); this.expect(')'); conns.push({ port, e }); }
            else conns.push({ port, e: { k: 'id', name: port } });
          } else if (this.is(',')) conns.push({ port: null, e: null });
          else conns.push({ port: null, e: this.expr() });
        } while (this.accept(','));
        this.expect(')');
        items.push({ k: 'inst', mod, name, params, conns, line });
      } while (this.accept(','));
      this.expect(';');
    }

    // ---------------- statements
    stmt() {
      const c = this.cur; const line = c.line;
      if (this.accept(';')) return { k: 'null', line };
      if (c.t === 'op' && c.v === '#') { this.p++; this.delayValue(); return this.stmt(); }
      if (c.t === 'op' && c.v === '@') { this.p++; this.sensitivity(); return this.stmt(); }
      if (c.t === 'sys') {
        this.p++; const args = [];
        if (this.accept('(')) { if (!this.is(')')) do { args.push(this.is(',') ? null : this.expr()); } while (this.accept(',')); this.expect(')'); }
        this.expect(';');
        return { k: 'sys', name: c.v, args, line };
      }
      if (c.t === 'id') switch (c.v) {
        case 'begin': case 'fork': {
          this.p++; let label = null; if (this.accept(':')) label = this.ident();
          const stmts = [];
          const decls = [];
          while (!this.is('end') && !this.is('join')) {
            if (this.cur.t === 'eof') this.err("Missing 'end' for 'begin'", c);
            if (this.is('reg') || this.is('integer') || this.is('logic')) {
              const isInt = this.is('integer'); this.p++; const sg = isInt || !!this.accept('signed');
              const range = isInt ? { msb: numAst(31), lsb: numAst(0) } : this.optRange();
              decls.push({ k: 'decl', kind: 'reg', signed: sg, range, names: this.nameList(false), line }); this.expect(';'); continue;
            }
            stmts.push(this.stmt());
          }
          this.p++; if (this.accept(':')) this.ident();
          return { k: 'block', stmts, decls, label, line };
        }
        case 'if': {
          this.p++; this.expect('('); const cond = this.expr(); this.expect(')');
          const then = this.stmt(); let els = null;
          if (this.accept('else')) els = this.stmt();
          return { k: 'if', cond, then, els, line };
        }
        case 'case': case 'casez': case 'casex': {
          this.p++; this.expect('('); const sel = this.expr(); this.expect(')');
          const items = []; let def = null;
          while (!this.accept('endcase')) {
            if (this.cur.t === 'eof') this.err("Missing 'endcase'", c);
            if (this.accept('default')) { this.accept(':'); def = this.stmt(); continue; }
            const labels = []; do { labels.push(this.expr()); } while (this.accept(','));
            this.expect(':');
            items.push({ labels, body: this.stmt() });
          }
          return { k: 'case', kind: c.v, sel, items, def, line };
        }
        case 'for': {
          this.p++; this.expect('(');
          let init = null;
          if (!this.is(';')) { if (this.accept('integer') || this.accept('int')) { } const l = this.lvalue(); this.expect('='); init = { k: 'ba', lhs: l, rhs: this.expr(), line }; }
          this.expect(';'); const cond = this.expr(); this.expect(';');
          const l2 = this.lvalue(); let step;
          if (this.accept('=')) step = { k: 'ba', lhs: l2, rhs: this.expr(), line };
          else if (this.accept('+')) { this.expect('+'); step = { k: 'ba', lhs: l2, rhs: { k: 'bin', op: '+', a: l2, b: numAst(1) }, line }; }
          else if (this.accept('-')) { this.expect('-'); step = { k: 'ba', lhs: l2, rhs: { k: 'bin', op: '-', a: l2, b: numAst(1) }, line }; }
          else this.err('Expected loop step');
          this.expect(')');
          return { k: 'for', init, cond, step, body: this.stmt(), line };
        }
        case 'while': { this.p++; this.expect('('); const cond = this.expr(); this.expect(')'); return { k: 'while', cond, body: this.stmt(), line }; }
        case 'repeat': { this.p++; this.expect('('); const n = this.expr(); this.expect(')'); return { k: 'repeat', n, body: this.stmt(), line }; }
        case 'forever': { this.p++; return { k: 'forever', body: this.stmt(), line }; }
        case 'disable': { this.p++; this.ident(); this.expect(';'); return { k: 'null', line }; }
        case 'assign': case 'deassign': case 'force': case 'release': this.err(`Procedural '${c.v}' is not supported`);
      }
      // task call: name(args); or name;
      if (c.t === 'id' && !KEYWORDS.has(c.v) && (this.peek().v === ';' || this.peek().v === '(') && this.peek().t === 'op') {
        // could still be an assignment like a(…) — not valid Verilog anyway
        this.p++;
        if (this.accept('(')) { let d = 1; while (d > 0) { if (this.cur.t === 'eof') this.err('Unbalanced parentheses'); if (this.is('(')) d++; if (this.is(')')) d--; this.p++; } }
        this.expect(';');
        return { k: 'null', line };
      }
      const lhs = this.lvalue();
      let kind;
      if (this.accept('=')) kind = 'ba'; else if (this.accept('<=')) kind = 'nba';
      else this.err(`Expected '=' or '<=' after '${describeAst(lhs)}'`);
      if (this.accept('#')) this.delayValue();
      if (this.is('@')) { this.p++; this.sensitivity(); }
      const rhs = this.expr();
      this.expect(';');
      return { k: kind, lhs, rhs, line };
    }

    lvalue() {
      const line = this.cur.line;
      if (this.accept('{')) {
        const items = []; do { items.push(this.lvalue()); } while (this.accept(','));
        this.expect('}');
        return { k: 'concat', items, line };
      }
      return this.postfix({ k: 'id', name: this.ident(), line });
    }

    postfix(base) {
      while (this.is('[')) {
        this.p++;
        const a = this.expr();
        if (this.accept(':')) { const b = this.expr(); this.expect(']'); base = { k: 'part', base, msb: a, lsb: b, line: base.line }; }
        else if (this.accept('+:')) { const w = this.expr(); this.expect(']'); base = { k: 'ipart', base, start: a, width: w, dir: '+', line: base.line }; }
        else if (this.accept('-:')) { const w = this.expr(); this.expect(']'); base = { k: 'ipart', base, start: a, width: w, dir: '-', line: base.line }; }
        else { this.expect(']'); base = { k: 'idx', base, idx: a, line: base.line }; }
      }
      return base;
    }

    // ---------------- expressions (precedence climbing)
    expr() {
      const c = this.binary(0);
      if (this.accept('?')) {
        const t = this.expr(); this.expect(':'); const f = this.expr();
        return { k: 'cond', c, t, f, line: c.line };
      }
      return c;
    }

    binary(minPrec) {
      let left = this.unary();
      for (; ;) {
        const c = this.cur; if (c.t !== 'op') break;
        const prec = BIN_PREC[c.v]; if (prec === undefined || prec < minPrec) break;
        this.p++;
        const right = c.v === '**' ? this.binary(prec) : this.binary(prec + 1);
        left = { k: 'bin', op: c.v, a: left, b: right, line: c.line };
      }
      return left;
    }

    unary() {
      const c = this.cur;
      if (c.t === 'op' && ['+', '-', '!', '~', '&', '|', '^', '~&', '~|', '~^', '^~'].includes(c.v)) {
        this.p++; const a = this.unary();
        return { k: 'un', op: c.v === '^~' ? '~^' : c.v, a, line: c.line };
      }
      return this.primary();
    }

    primary() {
      const c = this.cur; const line = c.line;
      if (c.t === 'num') { this.p++; return { k: 'num', tok: c, line }; }
      if (c.t === 'str') { this.p++; return { k: 'str', v: c.v, line }; }
      if (c.t === 'sys') {
        this.p++; const args = [];
        if (this.accept('(')) { if (!this.is(')')) do { args.push(this.expr()); } while (this.accept(',')); this.expect(')'); }
        return { k: 'sys', name: c.v, args, line };
      }
      if (this.accept('(')) { const e = this.expr(); this.expect(')'); return this.postfix({ k: 'paren', e, line }); }
      if (this.accept('{')) {
        const first = this.expr();
        if (this.accept('{')) { // replication {n{...}}
          const items = []; do { items.push(this.expr()); } while (this.accept(','));
          this.expect('}'); this.expect('}');
          return this.postfix({ k: 'repl', n: first, items, line });
        }
        const items = [first]; while (this.accept(',')) items.push(this.expr());
        this.expect('}');
        return this.postfix({ k: 'concat', items, line });
      }
      if (c.t === 'id' && !KEYWORDS.has(c.v)) {
        this.p++;
        if (this.is('(') ) { // function call
          this.p++; const args = [];
          if (!this.is(')')) do { args.push(this.expr()); } while (this.accept(','));
          this.expect(')');
          return { k: 'call', name: c.v, args, line };
        }
        return this.postfix({ k: 'id', name: c.v, line });
      }
      if (c.t === 'eof') this.err('Unexpected end of file inside an expression');
      this.err(`Unexpected '${c.v}' in expression`);
    }
  }

  const BIN_PREC = { '||': 1, '&&': 2, '|': 3, '~|': 3, '^': 4, '~^': 4, '^~': 4, '&': 5, '~&': 5, '==': 6, '!=': 6, '===': 6, '!==': 6,
    '<': 7, '<=': 7, '>': 7, '>=': 7, '<<': 8, '>>': 8, '<<<': 8, '>>>': 8, '+': 9, '-': 9, '*': 10, '/': 10, '%': 10, '**': 11 };
  const numAst = n => ({ k: 'num', tok: { size: null, base: 'd', digits: String(n), signed: true } });

  function describeAst(e) {
    if (!e) return '';
    switch (e.k) {
      case 'id': return e.name;
      case 'idx': return `${describeAst(e.base)}[${describeAst(e.idx)}]`;
      case 'part': return `${describeAst(e.base)}[${describeAst(e.msb)}:${describeAst(e.lsb)}]`;
      case 'ipart': return `${describeAst(e.base)}[${describeAst(e.start)}${e.dir}:${describeAst(e.width)}]`;
      case 'num': return numText(e.tok);
      case 'concat': return '{' + e.items.map(describeAst).join(', ') + '}';
      case 'repl': return `{${describeAst(e.n)}{${e.items.map(describeAst).join(', ')}}}`;
      case 'un': return e.op + describeAst(e.a);
      case 'bin': return `${describeAst(e.a)} ${e.op} ${describeAst(e.b)}`;
      case 'paren': return `(${describeAst(e.e)})`;
      case 'cond': return `${describeAst(e.c)} ? ${describeAst(e.t)} : ${describeAst(e.f)}`;
      case 'call': case 'sys': return `${e.name}(${e.args.map(describeAst).join(', ')})`;
      default: return '?';
    }
  }
  const numText = t => t.base === 'd' && t.size == null ? t.digits : `${t.size != null ? t.size : ''}'${t.signed ? 's' : ''}${t.base}${t.digits}`;

  // ------------------------------------------------------------------ IR
  // IR node: {op, nw (self width), s (signed), w (final width), xs (extension signedness), a:[...]}
  let irId = 0;
  const mk = (op, nw, s, a, extra) => Object.assign({ id: ++irId, op, nw, s: !!s, a: a || [] }, extra || {});
  const C = (v, w = 32, s = false) => mk('const', w, s, [], { val: typeof v === 'object' ? val(w, v.v, v.x) : val(w, BigInt(v)) });

  const CONTEXT_BIN = new Set(['+', '-', '*', '/', '%', '&', '|', '^', '~^', '~&', '~|']);
  const CMP_BIN = new Set(['==', '!=', '===', '!==', '<', '<=', '>', '>=']);

  function wrapCast(n, W, S) {
    const c = mk('cast', W, S, [n], { wrap: true }); c.w = W; c.xs = S; c.finW = W; c.finS = S; return c;
  }
  function fin(n, W, S) {
    if (n.w !== undefined) {
      if (n.finW === W && n.finS === S) return n;
      if (n.w === W && (n.xs === S || n.w === n.nw)) return n;
      return wrapCast(n, Math.max(W, n.w), S);
    }
    n.finW = W; n.finS = S;
    const self = (x) => fin(x, x.nw, x.s);
    switch (n.op) {
      case 'bin':
        if (CONTEXT_BIN.has(n.name)) {
          n.w = Math.max(n.nw, W); n.xs = S;
          n.a[0] = fin(n.a[0], n.w, S); n.a[1] = fin(n.a[1], n.w, S);
        } else if (CMP_BIN.has(n.name)) {
          n.w = Math.max(1, W); n.xs = false;
          const ow = Math.max(n.a[0].w !== undefined ? n.a[0].w : n.a[0].nw, n.a[1].w !== undefined ? n.a[1].w : n.a[1].nw); const os = n.a[0].s && n.a[1].s;
          n.a[0] = fin(n.a[0], ow, os); n.a[1] = fin(n.a[1], ow, os); n.cmpSigned = os;
        } else if (n.name === '&&' || n.name === '||') {
          n.w = Math.max(1, W); n.xs = false; n.a[0] = self(n.a[0]); n.a[1] = self(n.a[1]);
        } else { // shifts, power: left operand context-determined, right self-determined
          n.w = Math.max(n.nw, W); n.xs = S;
          n.a[0] = fin(n.a[0], n.w, S); n.a[1] = self(n.a[1]);
        }
        return n;
      case 'un':
        if (n.name === '~' || n.name === '-' || n.name === '+') { n.w = Math.max(n.nw, W); n.xs = S; n.a[0] = fin(n.a[0], n.w, S); }
        else { n.w = Math.max(1, W); n.xs = false; n.a[0] = self(n.a[0]); }
        return n;
      case 'cond':
        n.w = Math.max(n.nw, W); n.xs = S;
        n.a[0] = self(n.a[0]); n.a[1] = fin(n.a[1], n.w, S); n.a[2] = fin(n.a[2], n.w, S);
        return n;
      case 'case': {
        n.w = Math.max(n.nw, W); n.xs = S;
        const sw = Math.max(n.a[0].w !== undefined ? n.a[0].w : n.a[0].nw, ...n.items.flatMap(it => it.m.map(m => m.w !== undefined ? m.w : m.nw)));
        n.a[0] = fin(n.a[0], sw, false);
        n.items.forEach(it => { it.m = it.m.map(m => fin(m, sw, false)); it.v = fin(it.v, n.w, S); });
        if (n.def) n.def = fin(n.def, n.w, S);
        return n;
      }
      case 'concat': case 'repl':
        n.w = Math.max(n.nw, W); n.xs = false;
        n.a = n.a.map(x => { const y = self(x); return y.w === x.nw ? y : (() => { const c = mk('cast', x.nw, false, [y], { wrap: true }); c.w = x.nw; c.xs = false; c.finW = x.nw; c.finS = false; return c; })(); });
        return n;
      case 'cast':
        n.w = Math.max(n.nw, W); n.xs = S; if (n.a[0].w === undefined) n.a[0] = self(n.a[0]); return n;
      case 'sel': case 'memrd':
        n.w = Math.max(n.nw, W); n.xs = S; n.a = n.a.map(self); return n;
      case 'setbits':
        n.w = Math.max(n.nw, W); n.xs = S; n.a[0] = fin(n.a[0], n.nw, n.a[0].s); n.a[1] = self(n.a[1]); if (n.a[2]) n.a[2] = self(n.a[2]); return n;
      default: // const, ref, sys
        n.w = Math.max(n.nw, W); n.xs = S; return n;
    }
  }
  // Finalize an expression assigned to something of width W (signedness follows the expression)
  const finTo = (n, W) => fin(n, Math.max(n.nw, W), n.s);

  // ------------------------------------------------------------------ evaluation of IR
  function evalIR(n, env) {
    let r;
    switch (n.op) {
      case 'const': r = n.val; break;
      case 'ref': r = env.get(n.net); break;
      case 'sel': {
        const b = evalIR(n.a[0], env);
        let pos;
        if (n.a[1]) { const p = evalIR(n.a[1], env); if (!known(p)) { r = allX(n.nw); break; } pos = Number(n.a[1].s ? toSigned(p.v, p.w) : p.v); pos = n.dirDown ? (n.base0 - pos) : (pos - n.base0); pos += (n.posAdj || 0); }
        else pos = n.lo;
        r = extract(b, pos, n.nw);
        break;
      }
      case 'memrd': {
        const mem = env.mem(n.net); const a = evalIR(n.a[0], env);
        if (!known(a)) { r = allX(n.nw); break; }
        const i = Number(a.v) - n.net.mem.lo;
        r = (i >= 0 && i < mem.length && mem[i]) ? mem[i] : allX(n.nw);
        break;
      }
      case 'concat': {
        let v = 0n, x = 0n, w = 0;
        for (const e of n.a) { const p = evalIR(e, env); v = (v << BigInt(e.w)) | (p.v & mask(e.w)); x = (x << BigInt(e.w)) | (p.x & mask(e.w)); w += e.w; }
        r = { w, v, x }; break;
      }
      case 'repl': {
        let v = 0n, x = 0n; const p = evalIR(n.a[0], env); const ew = n.a[0].w;
        for (let i = 0; i < n.count; i++) { v = (v << BigInt(ew)) | p.v; x = (x << BigInt(ew)) | p.x; }
        r = { w: n.nw, v, x }; break;
      }
      case 'un': r = evalUn(n, evalIR(n.a[0], env)); break;
      case 'bin': {
        if (n.name === '&&' || n.name === '||') {
          const a = truth(evalIR(n.a[0], env));
          if (env && env.full) evalIR(n.a[1], env);
          if (n.name === '&&' && a === 0) { r = val(1, 0n); break; }
          if (n.name === '||' && a === 1) { r = val(1, 1n); break; }
          const b = truth(evalIR(n.a[1], env));
          r = n.name === '&&' ? (a === 1 && b === 1 ? val(1, 1n) : (b === 0 ? val(1, 0n) : allX(1)))
                              : (b === 1 ? val(1, 1n) : (a === 0 && b === 0 ? val(1, 0n) : allX(1)));
          break;
        }
        r = evalBin(n, evalIR(n.a[0], env), evalIR(n.a[1], env)); break;
      }
      case 'cond': {
        const c = truth(evalIR(n.a[0], env));
        if (env && env.full) { evalIR(n.a[1], env); evalIR(n.a[2], env); }
        if (c === 1) r = evalIR(n.a[1], env);
        else if (c === 0) r = evalIR(n.a[2], env);
        else { const a = evalIR(n.a[1], env), b = evalIR(n.a[2], env); const diff = (a.v ^ b.v) | a.x | b.x; r = { w: n.w, v: a.v & ~diff, x: diff & mask(n.w) }; }
        n.taken = c; break;
      }
      case 'case': {
        const s = evalIR(n.a[0], env); r = null; n.taken = -1;
        outer: for (let i = 0; i < n.items.length; i++) {
          for (const m of n.items[i].m) { if (caseMatch(n.kind, s, evalIR(m, env))) { r = evalIR(n.items[i].v, env); n.taken = i; break outer; } }
        }
        if (!r) { r = n.def ? evalIR(n.def, env) : allX(n.w); }
        if (env && env.full) { n.items.forEach(it => evalIR(it.v, env)); if (n.def) evalIR(n.def, env); }
        break;
      }
      case 'setbits': {
        const base = evalIR(n.a[0], env); const v = evalIR(n.a[1], env);
        let pos = n.lo;
        if (n.a[2]) { const p = evalIR(n.a[2], env); if (!known(p)) { r = base; break; } pos = Number(p.v); pos = n.dirDown ? (n.base0 - pos) : (pos - n.base0); pos += (n.posAdj || 0); }
        r = insert(base, pos, n.sw, v); break;
      }
      case 'sys': r = n.val || allX(n.nw); break;
      case 'cast': r = evalIR(n.a[0], env); break;
      default: throw new Error('eval: ' + n.op);
    }
    if (r.w !== n.w) r = resize(r, n.w, n.xs);
    n.last = r;
    return r;
  }

  function extract(b, pos, w) {
    // bits outside the vector read as x
    let v = 0n, x = 0n;
    for (let i = 0; i < w; i++) {
      const p = pos + i;
      if (p < 0 || p >= b.w) { x |= 1n << BigInt(i); continue; }
      const bb = BigInt(p);
      if ((b.x >> bb) & 1n) { x |= 1n << BigInt(i); if ((b.v >> bb) & 1n) v |= 1n << BigInt(i); }
      else if ((b.v >> bb) & 1n) v |= 1n << BigInt(i);
    }
    if (pos >= 0 && pos + w <= b.w) return { w, v: (b.v >> BigInt(pos)) & mask(w), x: (b.x >> BigInt(pos)) & mask(w) };
    return { w, v, x };
  }
  function insert(base, pos, w, v) {
    let rv = base.v, rx = base.x;
    for (let i = 0; i < w; i++) {
      const p = pos + i; if (p < 0 || p >= base.w) continue;
      const b = 1n << BigInt(p); const sb = 1n << BigInt(i);
      rv = (v.v & sb) ? (rv | b) : (rv & ~b);
      rx = (i < v.w && (v.x & sb)) ? (rx | b) : (rx & ~b);
    }
    return { w: base.w, v: rv, x: rx };
  }
  function truth(a) { if (kv(a) !== 0n) return 1; if (a.x) return -1; return 0; }
  function caseMatch(kind, s, m) {
    const w = Math.max(s.w, m.w); s = resize(s, w, false); m = resize(m, w, false);
    if (kind === 'case') return s.v === m.v && s.x === m.x;
    // casez: z (and ?) in either is don't-care; casex: x or z don't-care
    const dc = kind === 'casez' ? ((s.x & s.v) | (m.x & m.v)) : (s.x | m.x);
    const care = mask(w) & ~dc;
    return ((s.v ^ m.v) & care) === 0n && ((s.x ^ m.x) & care) === 0n;
  }
  function evalUn(n, a) {
    const w = n.w;
    switch (n.name) {
      case '~': return { w, v: ~a.v & mask(w) & ~a.x, x: a.x };
      case '+': return a;
      case '-': return a.x ? allX(w) : val(w, -a.v);
      case '!': { const t = truth(a); return t < 0 ? allX(1) : val(1, t ? 0n : 1n); }
      case '&': case '~&': { const k0 = ~a.v & ~a.x & mask(a.w); let r = k0 ? val(1, 0n) : (a.x ? allX(1) : val(1, 1n)); return n.name === '~&' ? evalUn({ name: '~', w: 1 }, r) : r; }
      case '|': case '~|': { let r = kv(a) ? val(1, 1n) : (a.x ? allX(1) : val(1, 0n)); return n.name === '~|' ? evalUn({ name: '~', w: 1 }, r) : r; }
      case '^': case '~^': { if (a.x) return allX(1); let c = 0n, v = a.v; while (v) { c ^= v & 1n; v >>= 1n; } return val(1, n.name === '^' ? c : c ^ 1n); }
    }
    throw new Error('unary ' + n.name);
  }
  function evalBin(n, a, b) {
    const w = n.w; const op = n.name;
    switch (op) {
      case '&': { const k0 = (~a.v & ~a.x) | (~b.v & ~b.x); const x = (a.x | b.x) & ~k0 & mask(w); return { w, v: a.v & b.v & ~x & mask(w), x }; }
      case '~&': return evalUn({ name: '~', w }, evalBin({ name: '&', w }, a, b));
      case '|': { const k1 = (a.v & ~a.x) | (b.v & ~b.x); const x = (a.x | b.x) & ~k1 & mask(w); return { w, v: k1 & mask(w), x }; }
      case '~|': return evalUn({ name: '~', w }, evalBin({ name: '|', w }, a, b));
      case '^': { const x = (a.x | b.x) & mask(w); return { w, v: (a.v ^ b.v) & ~x & mask(w), x }; }
      case '~^': { const x = (a.x | b.x) & mask(w); return { w, v: ~(a.v ^ b.v) & ~x & mask(w), x }; }
      case '+': case '-': case '*': case '/': case '%': case '**': {
        if (a.x || b.x) return allX(w);
        const sg = n.xs;
        const A = sg ? toSigned(a.v, w) : a.v; const B = sg ? toSigned(b.v, b.w) : b.v;
        let r;
        if (op === '+') r = A + B; else if (op === '-') r = A - B; else if (op === '*') r = A * B;
        else if (op === '/') { if (B === 0n) return allX(w); r = A / B; }
        else if (op === '%') { if (B === 0n) return allX(w); r = A % B; }
        else { if (B < 0n) return A === 1n ? val(w, 1n) : val(w, 0n); r = B > 4096n ? 0n : A ** B; }
        return val(w, r);
      }
      case '<<': case '<<<': { if (b.x) return allX(w); const s = b.v; if (s >= BigInt(w)) return val(w, 0n); return { w, v: (a.v << s) & mask(w), x: (a.x << s) & mask(w) }; }
      case '>>': case '>>>': {
        if (b.x) return allX(w); const s = b.v;
        if (op === '>>>' && n.xs) {
          const sbit = (a.v >> BigInt(w - 1)) & 1n, sx = (a.x >> BigInt(w - 1)) & 1n;
          if (s >= BigInt(w)) return sx ? allX(w) : val(w, sbit ? mask(w) : 0n);
          const fill = mask(w) & ~(mask(w) >> s);
          return { w, v: ((a.v >> s) | (sbit ? fill : 0n)) & mask(w), x: ((a.x >> s) | (sx ? fill : 0n)) & mask(w) };
        }
        if (s >= BigInt(w)) return val(w, 0n);
        return { w, v: a.v >> s, x: a.x >> s };
      }
      case '==': case '!=': {
        const care = ~(a.x | b.x) & mask(Math.max(a.w, b.w));
        if (((a.v ^ b.v) & care) !== 0n) return val(1, op === '==' ? 0n : 1n);
        if (a.x | b.x) return allX(1);
        return val(1, op === '==' ? 1n : 0n);
      }
      case '===': return val(1, a.v === b.v && a.x === b.x ? 1n : 0n);
      case '!==': return val(1, a.v === b.v && a.x === b.x ? 0n : 1n);
      case '<': case '<=': case '>': case '>=': {
        if (a.x || b.x) return allX(1);
        const sg = n.cmpSigned; const A = sg ? toSigned(a.v, a.w) : a.v, B = sg ? toSigned(b.v, b.w) : b.v;
        const r = op === '<' ? A < B : op === '<=' ? A <= B : op === '>' ? A > B : A >= B;
        return val(1, r ? 1n : 0n);
      }
    }
    throw new Error('binary ' + op);
  }

  // ------------------------------------------------------------------ elaboration
  function constEval(ir) { ir = finTo(ir, ir.nw); return evalIR(ir, { get: () => { throw new VError('not constant'); }, mem: () => { throw new VError('not constant'); } }); }
  const hasRefs = n => n.op === 'ref' || n.op === 'memrd' || (n.a && n.a.some(hasRefs)) || (n.items && n.items.some(it => it.m.some(hasRefs) || hasRefs(it.v))) || (n.def && hasRefs(n.def));

  class Elaborator {
    constructor(modules, opts) {
      this.mods = new Map();
      modules.forEach(m => { if (this.mods.has(m.name)) throw new VError(`Module '${m.name}' is declared twice`, m.line, m.file); this.mods.set(m.name, m); });
      this.nets = []; this.netByName = new Map();
      this.drivers = []; this.procs = []; this.inits = [];
      this.instances = []; // {path, mod, ports}
      this.warnings = [];
      this.opts = opts || {};
      this.depth = 0;
    }

    pickTop(pref) {
      if (pref && this.mods.has(pref)) return pref;
      const used = new Set();
      for (const m of this.mods.values()) collectInst(m.items, used);
      const tops = [...this.mods.keys()].filter(n => !used.has(n));
      if (tops.includes('top_module')) return 'top_module';
      if (this.mods.has('top_module')) return 'top_module';
      return tops[tops.length - 1] || [...this.mods.keys()].pop();
    }

    elaborate(topName) {
      const m = this.mods.get(topName);
      if (!m) throw new VError(`Module '${topName}' not found`, 1);
      this.top = this.elabModule(m, '', null, null);
      return this;
    }

    newNet(path, name, info) {
      const full = path + name;
      const n = Object.assign({ name: full, local: name, path, idx: this.nets.length }, info);
      this.nets.push(n); this.netByName.set(full, n);
      return n;
    }

    elabModule(mod, path, paramOverrides, parentScope) {
      if (++this.depth > 32) throw new VError('Module hierarchy too deep (recursive instantiation?)', mod.line, mod.file);
      const scope = { mod, path, names: new Map(), params: new Map(), funcs: new Map(), parent: null, ports: [] };
      // parameters: header params, then body params in order
      const overrides = paramOverrides || {};
      const headerParams = mod.params.filter(p => !p.local);
      for (const p of mod.params) {
        let v;
        if (!p.local && overrides.byName && overrides.byName[p.name] !== undefined) v = overrides.byName[p.name];
        else if (!p.local && overrides.byPos && overrides.byPos[headerParams.indexOf(p)] !== undefined) v = overrides.byPos[headerParams.indexOf(p)];
        else v = this.constExpr(p.expr, scope);
        scope.params.set(p.name, v);
      }
      // collect declarations (and body parameters) first so order doesn't matter
      this.declare(mod.items, scope, overrides, headerParams.length);
      // ports in order
      const ports = [];
      for (const pn of mod.portOrder) {
        const net = scope.names.get(pn);
        if (!net || !net.dir) throw new VError(`Port '${pn}' has no input/output declaration`, mod.line, mod.file);
        ports.push(net);
      }
      // nets declared as ports but missing from the header
      for (const net of scope.names.values()) if (net.dir && !mod.portOrder.includes(net.local)) throw new VError(`'${net.local}' is declared as ${net.dir} but is not in the port list of module '${mod.name}'`, net.line, mod.file);
      scope.ports = ports;
      this.items(mod.items, scope);
      this.depth--;
      return { mod, path, scope, ports };
    }

    declare(items, scope, overrides, nHeader) {
      for (const it of items) {
        if (it.k === 'param') {
          if (scope.params.has(it.name) && !it.local) continue;
          let v;
          const bodyIdx = nHeader + items.filter(x => x.k === 'param' && !x.local).indexOf(it);
          if (!it.local && overrides && overrides.byName && overrides.byName[it.name] !== undefined) v = overrides.byName[it.name];
          else if (!it.local && overrides && overrides.byPos && overrides.byPos[bodyIdx] !== undefined) v = overrides.byPos[bodyIdx];
          else v = this.constExpr(it.expr, scope);
          scope.params.set(it.name, v);
        } else if (it.k === 'decl') {
          for (const nm of it.names) this.declNet(it, nm, scope);
        } else if (it.k === 'function') {
          scope.funcs.set(it.name, it);
        } else if (it.k === 'genvar') {
          for (const nm of it.names) scope.names.set(nm.name, { genvar: true });
        }
      }
    }

    rangeOf(range, scope) {
      if (!range) return { msb: 0, lsb: 0, w: 1 };
      if (range.single) { const n = Number(this.constExpr(range.msb, scope).v); return { msb: n - 1, lsb: 0, w: n }; }
      const msb = Number(toSigned(this.constExpr(range.msb, scope).v, 32)), lsb = Number(toSigned(this.constExpr(range.lsb, scope).v, 32));
      const w = Math.abs(msb - lsb) + 1;
      if (w > 4096) throw new VError('Vector wider than 4096 bits is not supported', range.line);
      return { msb, lsb, w };
    }

    declNet(it, nm, scope) {
      const existing = scope.names.get(nm.name);
      const r = this.rangeOf(it.range, scope);
      if (existing && !existing.genvar) {
        // e.g. "output q;" then "reg q;" (non-ANSI): merge
        if (it.kind === 'reg') existing.kind = 'reg';
        if (it.range && existing.w === 1 && r.w > 1) Object.assign(existing, { msb: r.msb, lsb: r.lsb, w: r.w });
        if (it.signed) existing.signed = true;
        if (['input', 'output', 'inout'].includes(it.kind)) { existing.dir = it.kind; if (it.net === 'reg') existing.kind = 'reg'; }
        return existing;
      }
      const isPort = ['input', 'output', 'inout'].includes(it.kind);
      const net = this.newNet(scope.path, nm.name, {
        kind: isPort ? (it.net === 'reg' ? 'reg' : 'wire') : it.kind,
        dir: isPort ? it.kind : null, msb: r.msb, lsb: r.lsb, w: r.w, signed: !!it.signed, line: nm.line || it.line, integer: !!it.integer
      });
      if (nm.unpacked) {
        const u = this.rangeOf(nm.unpacked, scope);
        net.mem = { lo: Math.min(u.msb, u.lsb), hi: Math.max(u.msb, u.lsb), depth: u.w };
        if (u.w > 65536) throw new VError('Memory deeper than 65536 words is not supported', nm.line);
      }
      if (it.supply) this.drivers.push({ target: net, lo: 0, w: net.w, expr: finTo(C(it.supply === 'supply1' ? mask(net.w) : 0n, net.w), net.w), kind: 'assign', line: it.line, scope: scope.path });
      if (nm.init) {
        if (net.kind === 'reg') this.inits.push({ net, expr: this.rhs(nm.init, scope, net.w) });
        else this.drivers.push({ target: net, lo: 0, w: net.w, expr: trunc(this.rhs(nm.init, scope, net.w), net.w, false), kind: 'assign', line: nm.line || it.line, scope: scope.path, src: nm.init });
      }
      scope.names.set(nm.name, net);
      return net;
    }

    lookup(name, scope, line) {
      for (let s = scope; s; s = s.parent) {
        if (s.consts && s.consts.has(name)) return { const: s.consts.get(name) };
        if (s.params.has(name)) return { const: s.params.get(name) };
        if (s.names.has(name)) { const n = s.names.get(name); if (n.genvar) throw new VError(`genvar '${name}' used outside its generate loop`, line); return { net: n }; }
      }
      return null;
    }

    implicitNet(name, scope, line) {
      // Verilog creates an implicit 1-bit wire for undeclared identifiers in port connections / assign targets
      const net = this.newNet(scope.path, name, { kind: 'wire', dir: null, msb: 0, lsb: 0, w: 1, signed: false, line, implicit: true });
      let s = scope; while (s.parent) s = s.parent; s.names.set(name, net);
      this.warnings.push({ line, msg: `'${name}' is not declared; Verilog treats it as a 1-bit wire` });
      return net;
    }

    constExpr(ast, scope) {
      const ir = this.expr(ast, scope);
      if (hasRefs(ir)) throw new VError(`'${describeAst(ast)}' must be a constant expression`, ast.line);
      const r = constEval(ir);
      if (r.x) throw new VError(`'${describeAst(ast)}' evaluates to x`, ast.line);
      return Object.assign({}, r, { s: ir.s });
    }
    constInt(ast, scope) { const v = this.constExpr(ast, scope); return Number(v.s ? toSigned(v.v, v.w) : v.v); }

    rhs(ast, scope, w) { return finTo(this.expr(ast, scope), w); }

    // ---- expression AST -> IR (self-determined widths)
    expr(e, scope, fenv) {
      switch (e.k) {
        case 'num': { const v = numValue(e.tok); return mk('const', v.w, v.signed, [], { val: val(v.w, v.v, v.x), fill: v.fill, unsized: !v.sized }); }
        case 'str': { let v = 0n; for (const ch of e.v) v = (v << 8n) | BigInt(ch.charCodeAt(0) & 255); return mk('const', Math.max(8, e.v.length * 8), false, [], { val: val(Math.max(8, e.v.length * 8), v) }); }
        case 'paren': return this.expr(e.e, scope, fenv);
        case 'id': {
          if (fenv && fenv.has(e.name)) return fenv.get(e.name);
          const r = this.lookup(e.name, scope, e.line);
          if (!r) throw new VError(`'${e.name}' is not declared`, e.line);
          if (r.const) return mk('const', r.const.w, r.const.s, [], { val: val(r.const.w, r.const.v, r.const.x), param: e.name });
          if (r.net.mem) throw new VError(`Memory '${e.name}' must be indexed, e.g. ${e.name}[0]`, e.line);
          if (fenv && fenv.byNet && fenv.byNet.has(r.net)) return fenv.byNet.get(r.net);
          if (fenv && fenv.reads) fenv.reads.add(r.net);
          return mk('ref', r.net.w, r.net.signed, [], { net: r.net });
        }
        case 'idx': case 'part': case 'ipart': return this.select(e, scope, fenv);
        case 'concat': {
          const items = e.items.map(x => this.expr(x, scope, fenv));
          items.forEach((x, i) => { if (x.unsized && x.op === 'const') throw new VError('Unsized constants are not allowed in concatenations', e.line); });
          return mk('concat', items.reduce((s, x) => s + x.nw, 0), false, items);
        }
        case 'repl': {
          const n = this.constInt(e.n, scope);
          if (n < 0 || n > 4096) throw new VError('Bad replication count', e.line);
          const inner = e.items.length === 1 ? this.expr(e.items[0], scope, fenv) : mk('concat', 0, false, e.items.map(x => this.expr(x, scope, fenv)));
          if (inner.op === 'concat' && inner.nw === 0) inner.nw = inner.a.reduce((s, x) => s + x.nw, 0);
          if (n === 0) return C(0n, 1);
          return mk('repl', n * inner.nw, false, [inner], { count: n });
        }
        case 'un': {
          const a = this.expr(e.a, scope, fenv);
          if (['~', '-', '+'].includes(e.op)) return fold(mk('un', a.nw, a.s, [a], { name: e.op }));
          return fold(mk('un', 1, false, [a], { name: e.op }));
        }
        case 'bin': {
          const a = this.expr(e.a, scope, fenv), b = this.expr(e.b, scope, fenv);
          const op = e.op === '^~' ? '~^' : e.op;
          let n;
          if (CONTEXT_BIN.has(op)) n = mk('bin', Math.max(a.nw, b.nw), a.s && b.s, [a, b], { name: op });
          else if (CMP_BIN.has(op) || op === '&&' || op === '||') n = mk('bin', 1, false, [a, b], { name: op });
          else n = mk('bin', a.nw, a.s, [a, b], { name: op }); // shifts, **
          return fold(n);
        }
        case 'cond': {
          const c = this.expr(e.c, scope, fenv), t = this.expr(e.t, scope, fenv), f = this.expr(e.f, scope, fenv);
          return fold(mk('cond', Math.max(t.nw, f.nw), t.s && f.s, [c, t, f]));
        }
        case 'call': return this.callFunction(e, scope, fenv);
        case 'sys': {
          const nm = e.name;
          if (nm === '$signed' || nm === '$unsigned') { const a = this.expr(e.args[0], scope, fenv); return mk('cast', a.nw, nm === '$signed', [a], { name: nm }); }
          if (nm === '$clog2') { const v = this.constExpr(e.args[0], scope); let n = 0n, r = 0; while ((1n << n) < v.v) n++; r = Number(n); return C(r, 32, true); }
          if (nm === '$bits') { const a = this.expr(e.args[0], scope, fenv); return C(a.nw, 32, true); }
          if (nm === '$time' || nm === '$stime' || nm === '$realtime') return mk('sys', 64, false, [], { name: nm, val: val(64, 0n) });
          if (nm === '$random' || nm === '$urandom') return mk('sys', 32, nm === '$random', [], { name: nm, val: val(32, 0n) });
          throw new VError(`System function ${nm} is not supported in the live schematic`, e.line);
        }
      }
      throw new VError('Unsupported expression', e.line);
    }

    select(e, scope, fenv) {
      // find the root and the chain of selects
      const chain = []; let root = e;
      while (root.k === 'idx' || root.k === 'part' || root.k === 'ipart') { chain.unshift(root); root = root.base; }
      if (root.k !== 'id') throw new VError('Bit-select on an expression is not supported; use a wire', e.line);
      if (fenv && fenv.has(root.name)) {
        const base = fenv.get(root.name); const info = fenv.info.get(root.name);
        return this.applySelects(base, chain, info, scope, fenv, e);
      }
      const r = this.lookup(root.name, scope, e.line);
      if (!r) throw new VError(`'${root.name}' is not declared`, e.line);
      if (r.const) {
        const c = mk('const', r.const.w, r.const.s, [], { val: val(r.const.w, r.const.v, r.const.x), param: root.name });
        return this.applySelects(c, chain, { msb: r.const.w - 1, lsb: 0 }, scope, fenv, e);
      }
      const net = r.net;
      if (net.mem) {
        if (chain[0].k !== 'idx') throw new VError(`Memory '${net.local}' must be indexed with a single address`, e.line);
        if (fenv && fenv.reads) fenv.reads.add(net);
        const addr = this.expr(chain[0].idx, scope, fenv);
        const rd = fold(mk('memrd', net.w, net.signed, [addr], { net }));
        if (chain.length === 1) return rd;
        return this.applySelects(rd, chain.slice(1), net, scope, fenv, e);
      }
      if (fenv && fenv.byNet && fenv.byNet.has(net)) return this.applySelects(fenv.byNet.get(net), chain, net, scope, fenv, e);
      if (fenv && fenv.reads) fenv.reads.add(net);
      return this.applySelects(mk('ref', net.w, net.signed, [], { net }), chain, net, scope, fenv, e);
    }

    applySelects(base, chain, info, scope, fenv, e) {
      let cur = base; let msb = info.msb, lsb = info.lsb;
      for (const s of chain) {
        const down = msb >= lsb; // normal [7:0]
        const base0 = lsb;
        if (s.k === 'idx') {
          const ix = this.expr(s.idx, scope, fenv);
          if (!hasRefs(ix)) {
            const i = Number(toSigned(constEval(ix).v, Math.max(ix.nw, 1)));
            const pos = down ? i - lsb : lsb - i;
            cur = mk('sel', 1, false, [cur], { lo: pos, srcIdx: i });
          } else {
            cur = mk('sel', 1, false, [cur, ix], { base0, dirDown: !down, dyn: true });
          }
          msb = lsb = 0;
        } else if (s.k === 'part') {
          const a = this.constInt(s.msb, scope), b = this.constInt(s.lsb, scope);
          const pa = down ? a - lsb : lsb - a, pb = down ? b - lsb : lsb - b;
          const lo = Math.min(pa, pb), w = Math.abs(pa - pb) + 1;
          cur = mk('sel', w, false, [cur], { lo, srcMsb: a, srcLsb: b });
          msb = w - 1; lsb = 0;
        } else {
          const w = this.constInt(s.width, scope);
          const st = this.expr(s.start, scope, fenv);
          if (!hasRefs(st)) {
            const i = Number(toSigned(constEval(st).v, Math.max(st.nw, 1)));
            const lowIdx = s.dir === '+' ? (down ? i : i + w - 1) : (down ? i - w + 1 : i);
            const pos = down ? lowIdx - lsb : lsb - lowIdx;
            cur = mk('sel', w, false, [cur], { lo: down ? pos : pos - (0), srcMsb: s.dir === '+' ? i + w - 1 : i, srcLsb: s.dir === '+' ? i : i - w + 1 });
          } else {
            const posAdj = s.dir === '+' ? (down ? 0 : -(w - 1)) : (down ? -(w - 1) : 0);
            cur = mk('sel', w, false, [cur, st], { base0, dirDown: !down, posAdj, dyn: true });
          }
          msb = w - 1; lsb = 0;
        }
      }
      return fold(cur);
    }

    callFunction(e, scope, fenv) {
      let f = null;
      for (let s = scope; s && !f; s = s.parent) f = s.funcs.get(e.name);
      if (!f) throw new VError(`Function '${e.name}' is not declared`, e.line);
      if (e.args.length !== f.args.length) throw new VError(`Function '${e.name}' expects ${f.args.length} arguments`, e.line);
      if ((this.fdepth = (this.fdepth || 0) + 1) > 16) throw new VError('Function recursion is not supported', e.line);
      const fscope = { mod: scope.mod, path: scope.path, names: new Map(), params: new Map(), funcs: new Map(), parent: scope, consts: new Map() };
      const env = new SymEnv(null);
      const info = new Map();
      const declW = new Map();
      for (const d of f.decls) {
        if (d.k === 'param') { fscope.params.set(d.name, this.constExpr(d.expr, fscope)); continue; }
        const r = this.rangeOf(d.range, fscope);
        for (const nm of d.names) { declW.set(nm.name, { w: r.w, s: !!d.signed, msb: r.msb, lsb: r.lsb }); }
      }
      const rr = this.rangeOf(f.range, scope);
      declW.set(f.name, { w: f.range ? rr.w : 1, s: f.signed, msb: rr.msb, lsb: rr.lsb });
      // bind arguments
      const fv = new Map(); fv.info = info;
      for (const [nm, d] of declW) { info.set(nm, d); fv.set(nm, mk('const', d.w, d.s, [], { val: allX(d.w) })); }
      f.args.forEach((an, i) => { const d = declW.get(an); const a = this.expr(e.args[i], scope, fenv); fv.set(an, trunc(finTo(a, d.w), d.w, d.s)); });
      const sym = new SymExec(this, fscope, 'func');
      sym.vars = fv;
      sym.exec(f.body, env, C(1n, 1));
      this.fdepth--;
      const out = fv.get(f.name);
      return out;
    }

    // ---- module items
    items(items, scope) {
      for (const it of items) {
        switch (it.k) {
          case 'decl': for (const nm of it.names) { if (!scope.names.has(nm.name)) this.declNet(it, nm, scope); } break;
          case 'param': case 'function': case 'task': case 'genvar': break;
          case 'assign': this.contAssign(it.lhs, it.rhs, scope, it.line, 'assign', it); break;
          case 'gate': this.gate(it, scope); break;
          case 'always': this.always(it, scope); break;
          case 'initial': this.initial(it, scope); break;
          case 'inst': this.instance(it, scope); break;
          case 'genblock': {
            const sub = this.subScope(scope, it.label); this.declare(it.items, sub, null, 0); this.items(it.items, sub); break;
          }
          case 'genfor': this.genFor(it, scope); break;
          case 'genif': {
            const c = this.constExpr(it.cond, scope);
            const list = (c.v & ~c.x) ? it.then : it.els;
            const sub = this.subScope(scope, null); this.declare(list, sub, null, 0); this.items(list, sub); break;
          }
          default: throw new VError(`Unsupported item '${it.k}'`, it.line);
        }
      }
    }

    subScope(scope, label) {
      return { mod: scope.mod, path: label ? scope.path + label + '.' : scope.path, names: new Map(), params: new Map(), funcs: new Map(), parent: scope, consts: new Map(), label };
    }

    genFor(it, scope) {
      let i = this.constInt(it.init, scope); let guard = 0;
      for (; ;) {
        const s0 = this.subScope(scope, null); s0.consts.set(it.v, val32(i));
        const c = this.constExpr(it.cond, s0);
        if (!(c.v & ~c.x)) break;
        if (++guard > 4096) throw new VError('generate loop runs more than 4096 times', it.line);
        const sub = this.subScope(scope, it.label ? `${it.label}[${i}]` : `g${it.line}_${i}`);
        sub.consts.set(it.v, val32(i));
        this.declare(it.items, sub, null, 0);
        this.items(it.items, sub);
        i = Number(toSigned(this.constExpr(it.step, s0).v, 32));
      }
    }

    // continuous assignment: lhs can be net, bit/part select, or concat
    contAssign(lhsAst, rhsAst, scope, line, kind, srcItem) {
      const targets = this.lvalueTargets(lhsAst, scope, line, true);
      const totalW = targets.reduce((s, t) => s + t.w, 0);
      let rhs = finTo(this.expr(rhsAst, scope), totalW);
      let off = totalW;
      for (const t of targets) {
        off -= t.w;
        const piece = targets.length === 1 ? rhs : finTo(mk('sel', t.w, false, [rhs], { lo: off, internal: true }), t.w);
        this.drivers.push({ target: t.net, lo: t.lo, w: t.w, dyn: t.dyn, expr: trunc(piece, t.w, false), full: rhs, kind, line, scope: scope.path, srcItem, lhsAst, rhsAst });
      }
    }

    lvalueTargets(e, scope, line, implicitOk) {
      if (e.k === 'concat') return e.items.flatMap(x => this.lvalueTargets(x, scope, line, implicitOk));
      let root = e; const chain = [];
      while (root.k !== 'id') { if (!root.base) throw new VError('Invalid assignment target', line); chain.unshift(root); root = root.base; }
      let r = this.lookup(root.name, scope, line);
      if (!r && implicitOk) r = { net: this.implicitNet(root.name, scope, line) };
      if (!r) throw new VError(`'${root.name}' is not declared`, line);
      if (r.const) throw new VError(`Cannot assign to parameter '${root.name}'`, line);
      const net = r.net;
      if (net.dir === 'input' && this.depth === 1) throw new VError(`'${net.local}' is an input; it cannot be assigned inside the module`, line);
      if (!chain.length) return [{ net, lo: 0, w: net.w }];
      if (chain.length > 1 || net.mem) throw new VError('Unsupported assignment target', line);
      const s = chain[0]; const down = net.msb >= net.lsb;
      if (s.k === 'idx') {
        const i = this.constInt(s.idx, scope);
        return [{ net, lo: down ? i - net.lsb : net.lsb - i, w: 1 }];
      }
      if (s.k === 'part') {
        const a = this.constInt(s.msb, scope), b = this.constInt(s.lsb, scope);
        const pa = down ? a - net.lsb : net.lsb - a, pb = down ? b - net.lsb : net.lsb - b;
        return [{ net, lo: Math.min(pa, pb), w: Math.abs(pa - pb) + 1 }];
      }
      const w = this.constInt(s.width, scope), st = this.constInt(s.start, scope);
      const lowIdx = s.dir === '+' ? (down ? st : st + w - 1) : (down ? st - w + 1 : st);
      return [{ net, lo: down ? lowIdx - net.lsb : net.lsb - lowIdx, w }];
    }

    gate(it, scope) {
      const ins = it.ins.map(x => this.expr(x, scope));
      let e;
      const op = { and: '&', nand: '&', or: '|', nor: '|', xor: '^', xnor: '^' }[it.g];
      if (it.g === 'not' || it.g === 'buf') {
        // not/buf may have several outputs; the last terminal is the input
        const all = [it.out, ...it.ins]; const inp = this.expr(all[all.length - 1], scope);
        for (const o of all.slice(0, -1)) {
          const ex = it.g === 'not' ? mk('un', inp.nw, false, [inp], { name: '~' }) : inp;
          this.contAssignIR(o, ex, scope, it.line, it);
        }
        return;
      }
      e = ins.reduce((acc, x) => acc ? mk('bin', Math.max(acc.nw, x.nw), false, [acc, x], { name: op }) : x, null);
      if (it.g === 'nand' || it.g === 'nor' || it.g === 'xnor') e = mk('un', e.nw, false, [e], { name: '~' });
      e.gate = it.g; e.gateInst = it.inst;
      this.contAssignIR(it.out, e, scope, it.line, it);
    }
    contAssignIR(lhsAst, ir, scope, line, srcItem) {
      const targets = this.lvalueTargets(lhsAst, scope, line, true);
      const t = targets[0];
      this.drivers.push({ target: t.net, lo: t.lo, w: t.w, expr: trunc(finTo(ir, t.w), t.w, false), kind: 'gate', line, scope: scope.path, srcItem });
    }

    always(it, scope) {
      const sens = it.sens;
      if (!sens) throw new VError("'always' without a sensitivity list would loop forever; use always @(*) or always @(posedge clk)", it.line);
      const edges = sens === '*' ? [] : sens.filter(s => s.edge);
      if (sens !== '*' && edges.length && edges.length !== sens.length) throw new VError('Mixing edge and level events in one sensitivity list is not supported', it.line);
      const sym = new SymExec(this, scope, edges.length ? 'seq' : 'comb');
      const env = new SymEnv(null);
      sym.exec(it.body, env, C(1n, 1));
      if (!edges.length) {
        // combinational (or latch): each assigned variable gets a driver
        for (const [net, ex] of env.blocking) {
          if (net.mem || net.blockLocal) continue;
          if (net.kind !== 'reg' && !net.integer) throw new VError(`'${net.local}' is assigned inside always but declared as a wire; declare it as reg (output reg)`, it.line);
          this.drivers.push({ target: net, lo: 0, w: net.w, expr: trunc(finTo(ex, net.w), net.w, false), kind: 'comb', line: it.line, scope: scope.path, latch: selfRef(ex, net), srcItem: it });
        }
        for (const [net, ex] of env.nb) {
          if (net.mem || net.blockLocal) continue;
          if (env.blocking.has(net)) continue;
          this.drivers.push({ target: net, lo: 0, w: net.w, expr: trunc(finTo(ex, net.w), net.w, false), kind: 'comb', line: it.line, scope: scope.path, latch: selfRef(ex, net), srcItem: it });
        }
        if (env.memWrites.length) throw new VError('Memory writes in a combinational always block are not supported', it.line);
        // sensitivity list check (classic bug: missing signals)
        if (sens !== '*') {
          const listed = new Set(sens.map(s => s.e.k === 'id' ? s.e.name : null));
          const reads = new Set(); env.reads.forEach(n => reads.add(n.local));
          const missing = [...reads].filter(r => !listed.has(r) && ![...env.blocking.keys()].some(n => n.local === r));
          if (missing.length) this.warnings.push({ line: it.line, msg: `Sensitivity list is missing: ${missing.join(', ')} (use always @(*))` });
        }
        return;
      }
      const trig = edges.map(s => {
        if (s.e.k !== 'id') throw new VError('Edge events must be on a signal name', it.line);
        const r = this.lookup(s.e.name, scope, it.line);
        if (!r || !r.net) throw new VError(`'${s.e.name}' is not declared`, it.line);
        return { net: r.net, edge: s.edge };
      });
      const updates = [];
      const assigned = new Map(env.blocking); for (const [n, e] of env.nb) assigned.set(n, e);
      for (const [net, ex] of assigned) {
        if (net.mem || net.blockLocal) continue;
        if (net.kind !== 'reg' && !net.integer) throw new VError(`'${net.local}' is assigned inside always but declared as a wire; declare it as reg (output reg)`, it.line);
        updates.push({ net, expr: trunc(finTo(ex, net.w), net.w, false), blocking: env.blocking.has(net) && !env.nb.has(net) });
      }
      this.procs.push({ trig, updates, memWrites: env.memWrites, line: it.line, scope: scope.path, srcItem: it, path: scope.path });
    }

    initial(it, scope) {
      const sym = new SymExec(this, scope, 'init');
      const env = new SymEnv(null);
      try { sym.exec(it.body, env, C(1n, 1)); }
      catch (e) { if (e instanceof VError && /not supported|forever/.test(e.message)) { this.warnings.push({ line: it.line, msg: 'initial block skipped in the live view: ' + e.message }); return; } throw e; }
      const assigned = new Map(env.blocking); for (const [n, e] of env.nb) assigned.set(n, e);
      for (const [net, ex] of assigned) if (!net.mem && !net.blockLocal) this.inits.push({ net, expr: trunc(finTo(ex, net.w), net.w, false) });
      for (const mw of env.memWrites) this.inits.push({ mem: mw });
    }

    instance(it, scope) {
      const m = this.mods.get(it.mod);
      if (!m) throw new VError(`Module '${it.mod}' is not defined`, it.line);
      const ov = { byName: {}, byPos: [] };
      if (it.params) it.params.forEach((p, i) => { const v = this.constExpr(p.e, scope); if (p.name) ov.byName[p.name] = v; else ov.byPos[i] = v; });
      const childPath = scope.path + it.name + '.';
      const child = this.elabModule(m, childPath, ov, scope);
      // connect ports
      const conns = new Map();
      const named = it.conns.some(c => c.port);
      if (it.conns.some(c => c.wildcard)) {
        for (const p of child.ports) { const r = this.lookup(p.local, scope, it.line); if (r && r.net) conns.set(p.local, { k: 'id', name: p.local }); }
      }
      it.conns.forEach((c, i) => {
        if (c.wildcard) return;
        if (named && !c.port) throw new VError('Cannot mix named and positional port connections', it.line);
        if (named) {
          if (!child.ports.some(p => p.local === c.port)) throw new VError(`Module '${it.mod}' has no port named '${c.port}'`, it.line);
          if (conns.has(c.port)) throw new VError(`Port '${c.port}' is connected twice`, it.line);
          conns.set(c.port, c.e);
        } else {
          if (i >= child.ports.length) throw new VError(`Too many port connections for '${it.mod}' (it has ${child.ports.length} ports)`, it.line);
          conns.set(child.ports[i].local, c.e);
        }
      });
      const pins = [];
      for (const p of child.ports) {
        const e = conns.get(p.local);
        if (!e) { pins.push({ port: p, dir: p.dir, expr: null }); continue; }
        if (p.dir === 'input') {
          const ir = finTo(this.expr(e, scope), p.w);
          if (ir.nw > p.w) this.warnings.push({ line: it.line, msg: `Port '${p.local}' of '${it.name}' is ${p.w} bit(s) but '${describeAst(e)}' is ${ir.nw} bits; extra bits are dropped` });
          this.drivers.push({ target: p, lo: 0, w: p.w, expr: trunc(ir, p.w, false), kind: 'port-in', inst: childPath, line: it.line, scope: scope.path });
          pins.push({ port: p, dir: 'input', expr: ir, ast: e });
        } else {
          const targets = this.lvalueTargets(e, scope, it.line, true);
          const totalW = targets.reduce((s, t) => s + t.w, 0);
          if (totalW !== p.w) this.warnings.push({ line: it.line, msg: `Port '${p.local}' of '${it.name}' is ${p.w} bit(s) but is connected to ${totalW} bit(s)` });
          let off = totalW;
          const src = finTo(mk('ref', p.w, p.signed, [], { net: p }), totalW);
          for (const t of targets) {
            off -= t.w;
            const piece = finTo(mk('sel', t.w, false, [src], { lo: off, internal: true }), t.w);
            this.drivers.push({ target: t.net, lo: t.lo, w: t.w, expr: piece, kind: 'port-out', inst: childPath, line: it.line, scope: scope.path, port: p });
          }
          pins.push({ port: p, dir: 'output', targets, ast: e });
        }
      }
      this.instances.push({ path: childPath, name: it.name, mod: it.mod, parentPath: scope.path, pins, line: it.line, child });
    }
  }

  const val32 = i => ({ w: 32, v: BigInt.asUintN(32, BigInt(i)), x: 0n, s: true });
  function trunc(ir, w, s) { if (ir.w === w) return ir; const n = mk('cast', w, s, [ir], { wrap: true, trunc: true }); n.w = w; n.xs = s; n.finW = w; n.finS = s; return n; }
  function selfRef(ex, net) { let f = false; (function walk(n) { if (f || !n) return; if (n.op === 'ref' && n.net === net) f = true; (n.a || []).forEach(walk); (n.items || []).forEach(it => { it.m.forEach(walk); walk(it.v); }); if (n.def) walk(n.def); })(ex); return f; }
  function collectInst(items, used) { for (const it of items) { if (it.k === 'inst') used.add(it.mod); if (it.items) collectInst(it.items, used); if (it.then) collectInst(it.then, used); if (it.els) collectInst(it.els, used); } }

  // constant folding for nodes without references (keeps the schematic clean)
  function fold(n) {
    if (n.op === 'const' || hasRefs(n) || n.op === 'sys') return n;
    if (n.a && n.a.some(x => x.op === 'sys')) return n;
    try {
      const copy = finTo(cloneIR(n), n.nw); const v = evalIR(copy, null);
      return mk('const', n.nw, n.s, [], { val: resize(v, n.nw, n.s), folded: true });
    } catch (e) { return n; }
  }
  function cloneIR(n) { const c = Object.assign({}, n); delete c.w; delete c.finW; delete c.finS; c.a = (n.a || []).map(cloneIR); if (n.items) c.items = n.items.map(it => ({ m: it.m.map(cloneIR), v: cloneIR(it.v) })); if (n.def) c.def = cloneIR(n.def); return c; }

  // ------------------------------------------------------------------ symbolic execution of procedural code
  class SymEnv {
    constructor(parent) { this.blocking = new Map(); this.nb = new Map(); this.memWrites = []; this.reads = new Set(); }
  }

  class SymExec {
    constructor(el, scope, mode) { this.el = el; this.scope = scope; this.mode = mode; this.vars = null; this.steps = 0; this.locals = new Map(); }

    // read a variable: blocking value if assigned earlier in this block, else the net
    readNet(net, env) {
      if (env.blocking.has(net)) return env.blocking.get(net);
      env.reads.add(net);
      return mk('ref', net.w, net.signed, [], { net });
    }

    exprIn(ast, env) {
      const fenv = new Map(); fenv.info = new Map();
      if (this.vars) { for (const [k, v] of this.vars) fenv.set(k, v); this.vars.info && this.vars.info.forEach((v, k) => fenv.info.set(k, v)); }
      for (const [k, v] of this.locals) { fenv.set(k, env.blocking.get(v) || mk('ref', v.w, v.signed, [], { net: v })); fenv.info.set(k, v); }
      fenv.byNet = env.blocking; fenv.reads = env.reads;
      return this.el.expr(ast, this.scope, fenv);
    }

    exec(st, env, pc) {
      if (++this.steps > 200000) throw new VError('Procedural block is too large to unroll (infinite loop?)', st.line);
      switch (st.k) {
        case 'null': case 'sys': return;
        case 'block': {
          if (st.decls) for (const d of st.decls) {
            const r = this.el.rangeOf(d.range, this.scope);
            for (const nm of d.names) {
              const net = { name: this.scope.path + '$' + nm.name, local: nm.name, w: r.w, msb: r.msb, lsb: r.lsb, signed: !!d.signed, kind: 'reg', blockLocal: true, integer: true };
              this.locals.set(nm.name, net);
            }
          }
          for (const s of st.stmts) this.exec(s, env, pc);
          return;
        }
        case 'ba': case 'nba': return this.assign(st, env, pc);
        case 'if': {
          const c = finTo(this.exprIn(st.cond, env), 1);
          const cv = isConst(c) ? truth(constEval(c)) : null;
          if (cv === 1) return this.exec(st.then, env, pc);
          if (cv === 0) { if (st.els) this.exec(st.els, env, pc); return; }
          const e1 = forkEnv(env), e2 = forkEnv(env);
          this.exec(st.then, e1, andIR(pc, c));
          if (st.els) this.exec(st.els, e2, andIR(pc, notIR(c)));
          mergeIf(env, c, e1, e2);
          return;
        }
        case 'case': {
          const sel = this.exprIn(st.sel, env);
          const branches = st.items.map(it => {
            const e = forkEnv(env);
            const labels = it.labels.map(l => this.exprIn(l, env));
            this.exec(it.body, e, pc);
            return { labels, env: e };
          });
          const de = forkEnv(env);
          if (st.def) this.exec(st.def, de, pc);
          mergeCase(env, st.kind, sel, branches, de);
          return;
        }
        case 'for': {
          if (st.init) this.assign(st.init, env, pc);
          let n = 0;
          for (; ;) {
            const c = finTo(this.exprIn(st.cond, env), 1);
            if (!isConst(c)) throw new VError('for-loop bounds must be constant', st.line);
            if (truth(constEval(c)) !== 1) break;
            if (++n > 4096) throw new VError('for-loop runs more than 4096 times', st.line);
            this.exec(st.body, env, pc);
            this.assign(st.step, env, pc);
          }
          return;
        }
        case 'repeat': {
          const nv = finTo(this.exprIn(st.n, env), 32);
          if (!isConst(nv)) throw new VError('repeat count must be constant', st.line);
          const n = Number(constEval(nv).v); if (n > 4096) throw new VError('repeat runs more than 4096 times', st.line);
          for (let i = 0; i < n; i++) this.exec(st.body, env, pc);
          return;
        }
        case 'while': {
          let n = 0;
          for (; ;) {
            const c = finTo(this.exprIn(st.cond, env), 1);
            if (!isConst(c)) throw new VError('while-loop condition must be constant here', st.line);
            if (truth(constEval(c)) !== 1) break;
            if (++n > 4096) throw new VError('while-loop runs more than 4096 times', st.line);
            this.exec(st.body, env, pc);
          }
          return;
        }
        case 'forever': throw new VError("'forever' is not supported in the live view", st.line);
      }
      throw new VError('Unsupported statement', st.line);
    }

    assign(st, env, pc) {
      const blocking = st.k === 'ba';
      const rhsRaw = this.exprIn(st.rhs, env);
      // function-local variables
      if (this.vars && st.lhs.k === 'id' && this.vars.has(st.lhs.name)) {
        const d = this.vars.info.get(st.lhs.name);
        this.vars.set(st.lhs.name, trunc(finTo(rhsRaw, d.w), d.w, d.s));
        return;
      }
      if (this.vars && st.lhs.k !== 'concat') {
        let root = st.lhs; while (root.base) root = root.base;
        if (this.vars.has(root.name)) {
          const d = this.vars.info.get(root.name); const t = this.lvalueParts(st.lhs, env, d)[0];
          const cur = this.vars.get(root.name);
          this.vars.set(root.name, setBits(cur, t, trunc(finTo(rhsRaw, t.w), t.w, false), d));
          return;
        }
      }
      const parts = st.lhs.k === 'concat' ? st.lhs.items : [st.lhs];
      const targets = parts.map(p => this.lvalueParts(p, env)[0]);
      const totalW = targets.reduce((s, t) => s + t.w, 0);
      const rhs = finTo(rhsRaw, totalW);
      let off = totalW;
      for (const t of targets) {
        off -= t.w;
        const piece = targets.length === 1 ? trunc(rhs, t.w, false) : finTo(mk('sel', t.w, false, [rhs], { lo: off, internal: true }), t.w);
        if (t.mem) {
          env.memWrites.push({ net: t.net, addr: t.addr, data: piece, cond: pc, sel: t.sel, blocking, line: st.line });
          continue;
        }
        const net = t.net;
        const map = blocking ? env.blocking : env.nb;
        const cur = map.has(net) ? map.get(net) : (blocking ? this.readNet(net, env) : mk('ref', net.w, net.signed, [], { net }));
        let nv;
        if (t.whole) nv = piece;
        else nv = setBits(cur, t, piece, net);
        map.set(net, nv);
        if (blocking && env.nb.has(net)) { /* mixing on same var; blocking read value wins in-block */ }
      }
    }

    lvalueParts(e, env, finfo) {
      let root = e; const chain = [];
      while (root.k !== 'id') { if (!root.base) throw new VError('Invalid assignment target', e.line); chain.unshift(root); root = root.base; }
      let net;
      if (finfo) net = finfo;
      else if (this.locals.has(root.name)) net = this.locals.get(root.name);
      else {
        const r = this.el.lookup(root.name, this.scope, e.line);
        if (!r) throw new VError(`'${root.name}' is not declared`, e.line);
        if (r.const) throw new VError(`Cannot assign to parameter '${root.name}'`, e.line);
        net = r.net;
        if (net.dir === 'input') throw new VError(`'${net.local}' is an input; it cannot be assigned`, e.line);
      }
      if (net.mem) {
        if (!chain.length || chain[0].k !== 'idx') throw new VError(`Memory '${net.local}' must be written one word at a time: ${net.local}[addr] <= ...`, e.line);
        const addr = finTo(this.exprIn(chain[0].idx, env), 32);
        let sel = null;
        if (chain.length > 1) {
          const s = chain[1];
          if (s.k !== 'idx') throw new VError('Only single-bit selects of memory words are supported', e.line);
          sel = finTo(this.exprIn(s.idx, env), 32);
          return [{ net, mem: true, addr, sel, w: 1 }];
        }
        return [{ net, mem: true, addr, w: net.w }];
      }
      if (!chain.length) return [{ net, whole: true, w: net.w }];
      if (chain.length > 1) throw new VError('Unsupported assignment target', e.line);
      const s = chain[0]; const down = net.msb >= net.lsb;
      if (s.k === 'idx') {
        const ix = finTo(this.exprIn(s.idx, env), 1);
        if (isConst(ix)) { const i = Number(toSigned(constEval(ix).v, Math.max(ix.nw, 1))); return [{ net, lo: down ? i - net.lsb : net.lsb - i, w: 1 }]; }
        return [{ net, dynPos: ix, base0: net.lsb, dirDown: !down, w: 1 }];
      }
      if (s.k === 'part') {
        const a = this.el.constInt(s.msb, this.scope), b = this.el.constInt(s.lsb, this.scope);
        const pa = down ? a - net.lsb : net.lsb - a, pb = down ? b - net.lsb : net.lsb - b;
        return [{ net, lo: Math.min(pa, pb), w: Math.abs(pa - pb) + 1 }];
      }
      const w = this.el.constInt(s.width, this.scope);
      const st = finTo(this.exprIn(s.start, env), 1);
      if (isConst(st)) {
        const i = Number(toSigned(constEval(st).v, 32));
        const lowIdx = s.dir === '+' ? (down ? i : i + w - 1) : (down ? i - w + 1 : i);
        return [{ net, lo: down ? lowIdx - net.lsb : net.lsb - lowIdx, w }];
      }
      const posAdj = s.dir === '+' ? (down ? 0 : -(w - 1)) : (down ? -(w - 1) : 0);
      return [{ net, dynPos: st, base0: net.lsb, dirDown: !down, posAdj, w }];
    }
  }

  function setBits(cur, t, piece, net) {
    const n = mk('setbits', net.w, net.signed, t.dynPos ? [cur, piece, t.dynPos] : [cur, piece], { lo: t.lo, sw: t.w, base0: t.base0, dirDown: t.dirDown, posAdj: t.posAdj || 0 });
    return finTo(n, net.w);
  }
  const isConst = n => !hasRefs(n);
  function andIR(a, b) { if (a.op === 'const' && truth(a.val) === 1) return b; const n = mk('bin', 1, false, [a, b], { name: '&&' }); return finTo(n, 1); }
  function notIR(a) { return finTo(mk('un', 1, false, [a], { name: '!' }), 1); }
  function forkEnv(env) { const e = new SymEnv(); e.blocking = new Map(env.blocking); e.nb = new Map(env.nb); e.reads = env.reads; return e; }
  function mergeIf(env, c, e1, e2) {
    for (const kind of ['blocking', 'nb']) {
      const keys = new Set([...e1[kind].keys(), ...e2[kind].keys()]);
      for (const net of keys) {
        const base = env[kind].has(net) ? env[kind].get(net) : mk('ref', net.w, net.signed, [], { net });
        const t = e1[kind].has(net) ? e1[kind].get(net) : base;
        const f = e2[kind].has(net) ? e2[kind].get(net) : base;
        if (t === f) { env[kind].set(net, t); continue; }
        const n = mk('cond', net.w, net.signed, [c, t, f], { fromIf: true });
        env[kind].set(net, finTo(n, net.w));
      }
    }
    for (const mw of e1.memWrites) env.memWrites.push(mw);
    for (const mw of e2.memWrites) env.memWrites.push(mw);
  }

  function mergeCase(env, kind, sel, branches, de) {
    for (const k of ['blocking', 'nb']) {
      const keys = new Set(); branches.forEach(b => b.env[k].forEach((_, n) => keys.add(n))); de[k].forEach((_, n) => keys.add(n));
      for (const net of keys) {
        const base = env[k].has(net) ? env[k].get(net) : mk('ref', net.w, net.signed, [], { net });
        const items = branches.map(b => ({ m: b.labels, v: b.env[k].has(net) ? b.env[k].get(net) : base }));
        const def = de[k].has(net) ? de[k].get(net) : base;
        const n = mk('case', net.w, net.signed, [sel], { kind, items, def });
        env[k].set(net, finTo(n, net.w));
      }
    }
    // memory writes inside case branches: guard with the branch condition
    branches.forEach(b => b.env.memWrites.forEach(mw => {
      const conds = b.labels.map(l => finTo(mk('bin', 1, false, [sel, l], { name: '==' }), 1));
      const c = conds.reduce((a, x) => a ? finTo(mk('bin', 1, false, [a, x], { name: '||' }), 1) : x, null);
      env.memWrites.push(Object.assign({}, mw, { cond: andIR(mw.cond, c) }));
    }));
    de.memWrites.forEach(mw => env.memWrites.push(mw));
  }

  // ------------------------------------------------------------------ simulator (live view)
  class LiveSim {
    constructor(design) {
      this.d = design;
      this.vals = new Map(); this.mems = new Map();
      for (const n of design.nets) {
        if (n.mem) { this.mems.set(n, new Array(n.mem.depth).fill(null).map(() => allX(n.w))); continue; }
        // undriven nets are z; registers start as x
        this.vals.set(n, n.kind === 'reg' ? allX(n.w) : allZ(n.w));
      }
      const self = this;
      this.env = { get: n => self.vals.get(n) || (n.blockLocal ? allX(n.w) : allX(n.w)), mem: n => self.mems.get(n) };
      this.order = topoOrder(design.drivers);
      this.memVer = new Map();
      this.lastTrig = new Map();
      this.oscillating = false;
      this.time = 0;
      this.runInits();
      // always @* blocks wait for an event: variable initialisers are not one (matches Icarus)
      this.sigs = new Map();
      for (const d of this.order) if (d.kind === 'comb') { d.reads = d.reads || readSet(d.expr); this.sigs.set(d, this.sigOf(d)); }
      this.settle();
      this.snapshotTriggers();
    }

    runInits() {
      for (const it of this.d.inits) {
        if (it.mem) {
          const mw = it.mem; const c = truth(evalIR(mw.cond, this.env));
          if (c !== 1) continue;
          const a = evalIR(mw.addr, this.env); if (!known(a)) continue;
          const i = Number(a.v) - mw.net.mem.lo; const arr = this.mems.get(mw.net);
          if (i >= 0 && i < arr.length) arr[i] = resize(evalIR(mw.data, this.env), mw.net.w, false);
          continue;
        }
        this.vals.set(it.net, resize(evalIR(it.expr, this.env), it.net.w, false));
      }
    }

    // Evaluate every expression (both sides of every mux) so the schematic can show all wire values
    refreshDisplay() {
      const full = { get: this.env.get, mem: this.env.mem, full: true };
      for (const d of this.d.drivers) evalIR(d.expr, full);
      for (const p of this.d.procs) { p.updates.forEach(u => evalIR(u.expr, full)); p.memWrites.forEach(m => { evalIR(m.cond, full); evalIR(m.addr, full); evalIR(m.data, full); }); }
    }

    snapshotTriggers() { for (const p of this.d.procs) for (const t of p.trig) this.lastTrig.set(t.net, this.vals.get(t.net)); }

    setInput(name, v) {
      const net = typeof name === 'string' ? this.d.netByName.get(name) : name;
      if (!net) throw new Error('No input ' + name);
      const value = typeof v === 'object' ? resize(v, net.w, false) : val(net.w, BigInt(v));
      this.vals.set(net, value);
    }

    get(name) { const net = typeof name === 'string' ? this.d.netByName.get(name) : name; return net ? (net.mem ? null : this.vals.get(net)) : null; }

    sigOf(d) { let s = ''; for (const n of d.reads) s += n.mem ? 'm' + (this.memVer.get(n) || 0) + ',' : (this.vals.get(n) || {}).v + '/' + (this.vals.get(n) || {}).x + ','; return s; }

    writeDriver(d) {
      if (d.kind === 'comb') { const sg = this.sigOf(d); if (sg === this.sigs.get(d)) return false; this.sigs.set(d, sg); }
      const v = evalIR(d.expr, this.env);
      const cur = this.vals.get(d.target) || allX(d.target.w);
      let nv;
      if (d.lo === 0 && d.w === d.target.w) nv = resize(v, d.target.w, false);
      else nv = insert(cur, d.lo, d.w, resize(v, d.w, false));
      if (nv.v !== cur.v || nv.x !== cur.x) { this.vals.set(d.target, nv); return true; }
      return false;
    }

    settle() {
      // evaluate combinational drivers until stable
      for (let pass = 0; pass < 64; pass++) {
        let changed = false;
        for (const d of this.order) if (this.writeDriver(d)) changed = true;
        if (!changed) { this.oscillating = false; return true; }
      }
      this.oscillating = true;
      return false;
    }

    // propagate inputs, then fire any clocked processes whose edge happened; repeat until quiet
    update() {
      for (let round = 0; round < 64; round++) {
        this.settle();
        const fired = [];
        for (const p of this.d.procs) {
          for (const t of p.trig) {
            const prev = this.lastTrig.get(t.net), cur = this.vals.get(t.net);
            if (isEdge(prev, cur, t.edge)) { fired.push(p); break; }
          }
        }
        this.snapshotTriggers();
        if (!fired.length) return;
        // compute all next values first (nonblocking semantics), then commit
        const commits = [];
        for (const p of fired) {
          for (const u of p.updates) commits.push([u.net, resize(evalIR(u.expr, this.env), u.net.w, false)]);
          for (const mw of p.memWrites) {
            const c = truth(evalIR(mw.cond, this.env)); if (c !== 1) continue;
            const a = evalIR(mw.addr, this.env); if (!known(a)) continue;
            const data = evalIR(mw.data, this.env);
            const sel = mw.sel ? evalIR(mw.sel, this.env) : null;
            commits.push([mw.net, { mem: true, i: Number(a.v) - mw.net.mem.lo, data, sel }]);
          }
        }
        for (const [net, v] of commits) {
          if (v && v.mem) {
            const arr = this.mems.get(net); if (v.i < 0 || v.i >= arr.length) continue;
            if (v.sel) { if (known(v.sel)) arr[v.i] = insert(arr[v.i], Number(v.sel.v) - net.lsb, 1, v.data); }
            else arr[v.i] = resize(v.data, net.w, false);
            this.memVer.set(net, (this.memVer.get(net) || 0) + 1);
          } else this.vals.set(net, v);
        }
      }
    }

    clockTick(clkNet) {
      const net = typeof clkNet === 'string' ? this.d.netByName.get(clkNet) : clkNet;
      this.setInput(net, 1n); this.update();
      this.setInput(net, 0n); this.update();
      this.time++;
    }
  }

  function isEdge(prev, cur, edge) {
    if (!prev || !cur) return false;
    const p = bit(prev, 0), c = bit(cur, 0);
    if (p === c) return false;
    if (edge === 'pos') return (p === '0' && c !== '0') || (p !== '1' && c === '1');
    return (p === '1' && c !== '1') || (p !== '0' && c === '0');
  }

  function readSet(e) { const s = new Set(); (function w(n) { if (!n) return; if (n.op === 'ref' || n.op === 'memrd') s.add(n.net); (n.a || []).forEach(w); (n.items || []).forEach(it => { it.m.forEach(w); w(it.v); }); if (n.def) w(n.def); })(e); return s; }
  function topoOrder(drivers) {
    // order drivers so that a driver runs after the drivers of the nets it reads
    const byTarget = new Map();
    drivers.forEach(d => { if (!byTarget.has(d.target)) byTarget.set(d.target, []); byTarget.get(d.target).push(d); });
    const reads = d => { const s = new Set(); (function w(n) { if (!n) return; if (n.op === 'ref' || n.op === 'memrd') s.add(n.net); (n.a || []).forEach(w); (n.items || []).forEach(it => { it.m.forEach(w); w(it.v); }); if (n.def) w(n.def); })(d.expr); return s; };
    const state = new Map(); const out = [];
    const visit = d => {
      const st = state.get(d); if (st === 2 || st === 1) return;
      state.set(d, 1);
      for (const net of reads(d)) (byTarget.get(net) || []).forEach(visit);
      state.set(d, 2); out.push(d);
    };
    drivers.forEach(visit);
    return out;
  }

  // ------------------------------------------------------------------ public API
  function parse(sources) {
    const mods = [];
    for (const s of sources) {
      const toks = lex(s.code, s.name);
      const p = new Parser(toks, s.name);
      mods.push(...p.parseFile());
    }
    return mods;
  }

  // Build a design. sources: [{name, code}] (user code first, then library modules it needs)
  function build(sources, opts) {
    opts = opts || {};
    irId = 0;
    const mods = parse(sources);
    const el = new Elaborator(mods, opts);
    const top = el.pickTop(opts.top);
    el.elaborate(top);
    const design = {
      topName: top, top: el.top, nets: el.nets, netByName: el.netByName, drivers: el.drivers, procs: el.procs, inits: el.inits,
      instances: el.instances, warnings: el.warnings, modules: mods
    };
    design.inputs = el.top.ports.filter(p => p.dir === 'input');
    design.outputs = el.top.ports.filter(p => p.dir !== 'input');
    // clock / reset detection for the live view
    const trigNets = new Map();
    for (const p of el.procs) for (const t of p.trig) { if (!trigNets.has(t.net)) trigNets.set(t.net, new Set()); trigNets.get(t.net).add(t.edge); }
    design.clocks = design.inputs.filter(n => /^(clk|clock|i_clk|clk_in|ck)$/i.test(n.local) || (trigNets.has(n) && !/rst|reset|clr|clear/i.test(n.local)));
    design.sequential = el.procs.length > 0;
    return design;
  }

  // Lightweight port extraction that never throws (used for test bench generation and errors)
  function ports(code, top) {
    try {
      const d = build([{ name: 'design.v', code }], { top });
      return { top: d.topName, inputs: d.inputs.map(portInfo), outputs: d.outputs.map(portInfo), design: d };
    } catch (e) { return { error: e }; }
  }
  const portInfo = n => ({ name: n.local, w: n.w, msb: n.msb, lsb: n.lsb, signed: n.signed });

  global.VLog = { lex, parse, build, ports, LiveSim, VError, fmt, fromBin, val, resize, describeAst, evalIR, bit, allX, mask };
})(typeof window !== 'undefined' ? window : globalThis);
