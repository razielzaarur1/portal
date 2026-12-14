/* ==========================================================================
   VeriLearn grading engine (simulator.js)
     - Runs Icarus Verilog (ivlpp + ivl + vvp) as WebAssembly in a Web Worker
     - Grades the student's design against the lesson's reference solution:
       the same stimulus drives both, and every output is compared on every
       sample (lesson samples + reset + exhaustive / random vectors)
     - Returns per-sample rows (for the result table / truth table) and the
       VCD dump (for the waveform viewer)
   ========================================================================== */

const MODULE_LIBRARY = {
  half_adder: `
module half_adder (
    input a,
    input b,
    output sum,
    output cout,
    output y,
    output out
);
    assign sum = a ^ b;
    assign cout = a & b;
    assign y = sum;
    assign out = sum;
endmodule
`,
  full_adder: `
module full_adder (
    input a,
    input b,
    input cin,
    output sum,
    output cout,
    output y,
    output out
);
    wire s1, c1, c2;
    half_adder ha1 (.a(a), .b(b), .sum(s1), .cout(c1));
    half_adder ha2 (.a(s1), .b(cin), .sum(sum), .cout(c2));
    assign cout = c1 | c2;
    assign y = sum;
    assign out = sum;
endmodule
`,
  ripple_carry_adder_4bit: `
module ripple_carry_adder_4bit (
    input [3:0] a,
    input [3:0] b,
    input cin,
    output [3:0] sum,
    output cout
);
    wire c1, c2, c3;
    full_adder fa0 (a[0], b[0], cin, sum[0], c1);
    full_adder fa1 (a[1], b[1], c1, sum[1], c2);
    full_adder fa2 (a[2], b[2], c2, sum[2], c3);
    full_adder fa3 (a[3], b[3], c3, sum[3], cout);
endmodule
`,
  mux_2to1: `
module mux_2to1 (
    input a,
    input b,
    input sel,
    output y,
    output out
);
    assign y = sel ? b : a;
    assign out = sel ? b : a;
endmodule
`,
  mux_4to1: `
module mux_4to1 (
    input [3:0] in,
    input [1:0] sel,
    output y,
    output out
);
    wire m0, m1;
    mux_2to1 mux0 (.a(in[0]), .b(in[1]), .sel(sel[0]), .y(m0));
    mux_2to1 mux1 (.a(in[2]), .b(in[3]), .sel(sel[0]), .y(m1));
    mux_2to1 mux_final (.a(m0), .b(m1), .sel(sel[1]), .y(y));
    assign out = y;
endmodule
`,
  mux_8to1: `
module mux_8to1 (
    input [7:0] in,
    input [2:0] sel,
    output y,
    output out
);
    wire low_mux, high_mux;
    mux_4to1 m_low (.in(in[3:0]), .sel(sel[1:0]), .y(low_mux));
    mux_4to1 m_high (.in(in[7:4]), .sel(sel[1:0]), .y(high_mux));
    mux_2to1 m_final (.a(low_mux), .b(high_mux), .sel(sel[2]), .y(y));
    assign out = y;
endmodule
`,
  decoder_2to4: `
module decoder_2to4 (
    input [1:0] in,
    input en,
    output [3:0] out
);
    assign out[0] = en & (~in[1] & ~in[0]);
    assign out[1] = en & (~in[1] &  in[0]);
    assign out[2] = en & ( in[1] & ~in[0]);
    assign out[3] = en & ( in[1] &  in[0]);
endmodule
`,
  decoder_3to8: `
module decoder_3to8 (
    input [2:0] in,
    output [7:0] out
);
    wire en_low, en_high;
    assign en_low  = ~in[2];
    assign en_high =  in[2];
    decoder_2to4 dec_low  (.in(in[1:0]), .en(en_low),  .out(out[3:0]));
    decoder_2to4 dec_high (.in(in[1:0]), .en(en_high), .out(out[7:4]));
endmodule
`,
  d_flip_flop: `
module d_flip_flop (
    input clk,
    input d,
    output reg q
);
    initial q = 0;
    always @(posedge clk) begin
        q <= d;
    end
endmodule
`,
  register_4bit: `
module register_4bit (
    input clk,
    input reset,
    input [3:0] d,
    output reg [3:0] q
);
    initial q = 0;
    always @(posedge clk) begin
        if (reset) q <= 4'b0;
        else q <= d;
    end
endmodule
`,
  shift_register_4bit: `
module shift_register_4bit (
    input clk,
    input reset,
    input si,
    output reg [3:0] q
);
    initial q = 0;
    always @(posedge clk) begin
        if (reset) q <= 4'b0;
        else q <= {q[2:0], si};
    end
endmodule
`,
  add8: `
module add8 (
    input [7:0] a,
    input [7:0] b,
    input cin,
    output [7:0] sum,
    output cout
);
    assign {cout, sum} = a + b + cin;
endmodule
`,
  mod_a: `
module mod_a (
    input in1,
    input in2,
    output out_xor,
    output out_and,
    output out_val
);
    assign out_xor = in1 ^ in2;
    assign out_and = in1 & in2;
    assign out_val = in1 ^ in2;
endmodule
`,
  inverter_block: `
module inverter_block (
    input in_sig,
    output out_sig
);
    assign out_sig = ~in_sig;
endmodule
`,
  ram_block: `
module ram_block #(
    parameter DATA_WIDTH = 8,
    parameter ADDR_WIDTH = 4
) (
    input clk,
    input [ADDR_WIDTH-1:0] addr,
    input [DATA_WIDTH-1:0] wdata,
    output [DATA_WIDTH-1:0] rdata
);
    reg [DATA_WIDTH-1:0] memory [0:(1<<ADDR_WIDTH)-1];
    always @(posedge clk) begin
        memory[addr] <= wdata;
    end
    assign rdata = memory[addr];
endmodule
`
};


const stripComments = code => code.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/.*$/gm, '');

function getHelperDependencies(userCode) {
  const dependencies = [];
  const added = new Set();
  const own = stripComments(userCode);
  function scan(code) {
    for (const [name, modCode] of Object.entries(MODULE_LIBRARY)) {
      if (added.has(name)) continue;
      const used = new RegExp(`\\b${name}\\b\\s*(#\\s*\\(|[A-Za-z_])`).test(code);
      const declared = new RegExp(`\\bmodule\\s+${name}\\b`).test(own);
      if (used && !declared) {
        added.add(name);
        dependencies.push({ name: `${name}.v`, code: modCode });
        scan(modCode);
      }
    }
  }
  scan(own);
  return dependencies;
}

/* --------------------------------------------------------------------------
   Reference model: the lesson's solution, with every module renamed to *__ref
   so it can live next to the student's modules in one simulation.
   -------------------------------------------------------------------------- */
function buildReference(lesson) {
  const sol = lesson.solutionCode || '';
  const deps = getHelperDependencies(sol);
  const all = [sol, ...deps.map(d => d.code)].map(stripComments).join('\n');
  const names = [...all.matchAll(/\bmodule\s+([A-Za-z_]\w*)/g)].map(m => m[1]);
  let code = all;
  for (const n of names) {
    // instantiations first ("name inst (" / "name #("), then declarations
    code = code.replace(new RegExp(`(^|[^\\w.$])${n}(?=\\s*(#\\s*\\(|[A-Za-z_]\\w*\\s*\\())`, 'gm'), `$1${n}__ref`)
               .replace(new RegExp(`\\bmodule\\s+${n}\\b(?!__ref)`, 'g'), `module ${n}__ref`);
  }
  let info = null;
  if (window.VLog) {
    try {
      const d = window.VLog.build([{ name: 'solution.v', code: sol }, ...deps.map(x => ({ name: x.name, code: x.code }))]);
      info = describeDesign(d);
    } catch (e) { console.warn('Reference parse failed', e); }
  }
  if (!info) info = regexPorts(sol);
  return { code, info };
}

function describeDesign(d) {
  const trig = new Map();
  d.procs.forEach(p => p.trig.forEach(t => { if (!trig.has(t.net)) trig.set(t.net, new Set()); trig.get(t.net).add(t.edge); }));
  const isResetName = n => /^(a?rst|a?reset|areset|clr|clear|rst_?n|reset_?n|resetn|rstn|nrst|nreset|arst_?n|sreset)$/i.test(n);
  const port = n => ({ name: n.local, w: n.w, msb: n.msb, lsb: n.lsb, signed: n.signed });
  const inputs = d.inputs.map(n => {
    const p = port(n);
    const edges = trig.get(n);
    if (/^(clk|clock|ck|i_clk|clk_in)$/i.test(n.local) && n.w === 1) p.role = 'clock';
    else if (n.w === 1 && (isResetName(n.local) || (edges && d.clocks[0] && n !== d.clocks[0] && edges.size))) {
      p.role = 'reset';
      p.activeLow = /(_n|n|_b)$/i.test(n.local) && !/^(a?rst|reset|clr|clear|areset)$/i.test(n.local) || (edges && edges.has('neg') && !edges.has('pos'));
    } else if (edges && n.w === 1 && !p.role) p.role = 'clock';
    return p;
  });
  if (!inputs.some(p => p.role === 'clock') && d.clocks[0]) { const c = inputs.find(p => p.name === d.clocks[0].local); if (c) c.role = 'clock'; }
  return { top: d.topName, inputs, outputs: d.outputs.map(port), sequential: d.procs.length > 0 };
}

// Fallback port parser (only used if the JS front end cannot read the solution)
function regexPorts(code) {
  const clean = stripComments(code);
  const mods = [...clean.matchAll(/\bmodule\s+([A-Za-z_]\w*)/g)].map(m => m[1]);
  const top = mods.includes('top_module') ? 'top_module' : mods[mods.length - 1] || 'top_module';
  const m = clean.match(new RegExp(`\\bmodule\\s+${top}\\s*(?:#\\s*\\([\\s\\S]*?\\)\\s*)?\\(([\\s\\S]*?)\\);`));
  const inputs = [], outputs = [];
  if (m) {
    let dir = null, w = 1, msb = 0, lsb = 0;
    m[1].split(',').map(s => s.trim()).forEach(decl => {
      const pm = decl.match(/^(input|output|inout)?\s*(?:wire|reg|logic)?\s*(?:signed\s+)?(?:\[(\d+)\s*:\s*(\d+)\]\s*)?([A-Za-z_]\w*)$/);
      if (!pm) return;
      if (pm[1]) { dir = pm[1]; msb = pm[2] !== undefined ? +pm[2] : 0; lsb = pm[3] !== undefined ? +pm[3] : 0; w = Math.abs(msb - lsb) + 1; }
      const p = { name: pm[4], w, msb, lsb };
      if (dir === 'input') {
        if (/^(clk|clock)$/i.test(p.name)) p.role = 'clock';
        else if (/^(a?rst|reset|rst_n|reset_n|areset|clr)$/i.test(p.name)) { p.role = 'reset'; p.activeLow = /_n$/.test(p.name); }
        inputs.push(p);
      } else outputs.push(p);
    });
  }
  return { top, inputs, outputs, sequential: /posedge|negedge/.test(clean) };
}

/* --------------------------------------------------------------------------
   Test bench: drives the student's design and the reference with the same
   stimulus and compares every output on every sample.
     phase 1: the lesson's own sample vectors (in order)
     phase 2: reset pulse (sequential designs with a reset input)
     phase 3: every input combination (small combinational designs)
              or random vectors / random clock cycles
   Output lines:  @S <n> <phase> <mismatch> <time> <inputs...> | <yours ref>...
                  @OUT <name> <mismatches>     @DONE <samples> <errors>
   -------------------------------------------------------------------------- */
const TB_RANDOM_COMB = 300;
const TB_RANDOM_CYCLES = 200;
const TB_EXHAUSTIVE_BITS = 12;
const TB_TRUTH_TABLE_BITS = 6;
const TB_SHOW_RANDOM = 16;

function vlit(w, v) {
  const n = Number(v);
  if (typeof v === 'string' && /^[01xz]+$/i.test(v)) return `${w}'b${v}`;
  if (!Number.isFinite(n)) return `${w}'d0`;
  if (n < 0) return `-${w}'sd${-n}`;
  return `${w}'d${BigInt(Math.trunc(n))}`;
}

function generateTestbench(info, lesson, userTop) {
  const ins = info.inputs, outs = info.outputs;
  const clk = ins.find(p => p.role === 'clock');
  const rst = ins.find(p => p.role === 'reset');
  const data = ins.filter(p => p !== clk);
  const decl = (kw, p, suffix = '') => `    ${kw} ${p.w > 1 ? `[${p.w - 1}:0] ` : ''}${p.name}${suffix};\n`;
  const maxW = Math.max(1, ...outs.map(o => o.w));
  const expected = (lesson.expectedOutputs || []).filter(s => s && typeof s === 'object');
  const explicitClk = !!(clk && expected.length && expected[0][clk.name] !== undefined);
  const dataBits = data.reduce((s, p) => s + p.w, 0);
  const exhaustive = !info.sequential && !clk && dataBits <= TB_EXHAUSTIVE_BITS;
  const truthTable = exhaustive && dataBits <= TB_TRUTH_TABLE_BITS;
  const dumpLimit = expected.length + (rst ? 2 : 0) + (truthTable ? (1 << dataBits) : 40);

  let tb = `// VeriLearn auto-generated test bench (lesson ${lesson.id})\n\`timescale 1ns/1ps\n\nmodule tb;\n`;
  ins.forEach(p => tb += decl('reg', p));
  outs.forEach(p => { tb += decl('wire', p); tb += decl('wire', p, '__ref'); });
  tb += `    integer tb_samples = 0, tb_errors = 0, tb_shown = 0, tb_i = 0, tb_seed = ${lesson.id * 7919 + 17};\n`;
  outs.forEach((o, i) => tb += `    integer tb_mm${i} = 0;\n`);
  tb += `    reg tb_mismatch = 0, tb_show = 1, tb_clocked = 0;\n\n`;
  const conn = (suffix) => [...ins.map(p => `.${p.name}(${p.name})`), ...outs.map(p => `.${p.name}(${p.name}${suffix})`)].join(', ');
  tb += `    ${userTop} uut (${conn('')});\n`;
  tb += `    ${info.top}__ref ref_model (${conn('__ref')});\n\n`;
  // bitwise compare: a bit only counts when the reference bit is 0 or 1
  tb += `    function tb_differ(input [${maxW - 1}:0] u, input [${maxW - 1}:0] r, input integer w);\n`;
  tb += `        integer k;\n        begin\n            tb_differ = 0;\n`;
  tb += `            for (k = 0; k < w; k = k + 1)\n                if ((r[k] === 1'b0 || r[k] === 1'b1) && u[k] !== r[k]) tb_differ = 1;\n        end\n    endfunction\n\n`;
  tb += `    task tb_check(input integer phase);\n        begin\n            tb_samples = tb_samples + 1;\n            tb_mismatch = 0;\n`;
  outs.forEach((o, i) => {
    tb += `            if (tb_differ(${o.name}, ${o.name}__ref, ${o.w})${clk ? ` && (tb_clocked || !(^${o.name} === 1'bx))` : ''}) begin tb_mismatch = 1; tb_mm${i} = tb_mm${i} + 1; end\n`;
  });
  tb += `            if (tb_mismatch) tb_errors = tb_errors + 1;\n`;
  tb += `            if (tb_show || (tb_mismatch && tb_shown < 30)) begin\n                if (!tb_show) tb_shown = tb_shown + 1;\n`;
  const fmt = [...ins.map(() => '%b'), '|', ...outs.map(() => '%b %b')].join(' ');
  const args = [...ins.map(p => p.name), ...outs.flatMap(o => [o.name, o.name + '__ref'])].join(', ');
  tb += `                $display("@S %0d %0d %0d %0t ${fmt}", tb_samples, phase, tb_mismatch, $time${args ? ', ' + args : ''});\n            end\n`;
  tb += `            if (tb_samples == ${dumpLimit}) $dumpoff;\n        end\n    endtask\n\n`;
  if (clk) tb += `    always @(posedge ${clk.name}) tb_clocked = 1;\n\n`;

  const setInputs = (step) => data.map(p => `${p.name} = ${vlit(p.w, step[p.name] !== undefined ? step[p.name] : 0)}; `).join('');
  const randomAssign = () => {
    if (!data.length) return '';
    const total = dataBits; const words = Math.ceil(total / 32);
    let s = `{${data.map(p => p.name).join(', ')}} = {${Array(words).fill('$random(tb_seed)').join(', ')}}; `;
    if (rst) s += `${rst.name} = (($random(tb_seed) & 15) == 0) ? 1'b${rst.activeLow ? 0 : 1} : 1'b${rst.activeLow ? 1 : 0}; `;
    return s;
  };
  const cycle = (inputsCode, phase) => `        #1; ${inputsCode}\n        #4; ${clk.name} = 1;\n        #4; tb_check(${phase});\n        #1; ${clk.name} = 0;\n`;

  tb += `    initial begin\n        $dumpfile("/dump.vcd");\n        $dumpvars(1, tb);\n        $dumpvars(0, tb.uut);\n`;
  tb += '        ' + ins.map(p => `${p.name} = 0;`).join(' ') + '\n';
  if (rst && rst.activeLow) tb += `        ${rst.name} = 1;\n`;
  // phase 1: lesson samples
  expected.forEach(step => {
    if (explicitClk) tb += `        ${setInputs(step)}\n        #1; ${clk.name} = 1'b${step[clk.name] ? 1 : 0};\n        #4; tb_check(1);\n`;
    else if (clk) tb += cycle(setInputs(step), 1);
    else tb += `        ${setInputs(step)}\n        #5; tb_check(1);\n`;
  });
  if (explicitClk) tb += `        #1; ${clk.name} = 0;\n`;
  // phase 2: reset
  if (clk && rst) {
    for (let i = 0; i < 2; i++) tb += cycle(`${data.filter(p => p !== rst).map(p => `${p.name} = 0; `).join('')}${rst.name} = 1'b${rst.activeLow ? 0 : 1};`, 2);
    tb += `        ${rst.name} = 1'b${rst.activeLow ? 1 : 0};\n`;
  }
  // phase 3
  if (exhaustive && data.length) {
    tb += `        tb_show = ${truthTable ? 1 : 0};\n`;
    tb += `        for (tb_i = 0; tb_i < ${1 << dataBits}; tb_i = tb_i + 1) begin\n            {${data.map(p => p.name).join(', ')}} = tb_i;\n            #5; tb_check(3);\n        end\n`;
  } else if (clk) {
    tb += `        for (tb_i = 0; tb_i < ${TB_RANDOM_CYCLES}; tb_i = tb_i + 1) begin\n            tb_show = (tb_i < ${TB_SHOW_RANDOM});\n`;
    tb += cycle(randomAssign(), 3).replace(/^ {8}/gm, '            ');
    tb += `        end\n`;
  } else if (data.length) {
    tb += `        {${data.map(p => p.name).join(', ')}} = 0; tb_show = 1; #5; tb_check(3);\n`;
    tb += `        {${data.map(p => p.name).join(', ')}} = {${dataBits}{1'b1}}; #5; tb_check(3);\n`;
    tb += `        for (tb_i = 0; tb_i < ${TB_RANDOM_COMB}; tb_i = tb_i + 1) begin\n            tb_show = (tb_i < ${TB_SHOW_RANDOM});\n            ${randomAssign()}\n            #5; tb_check(3);\n        end\n`;
  } else {
    tb += `        #5; tb_check(3);\n`;
  }
  outs.forEach((o, i) => tb += `        $display("@OUT ${o.name} %0d", tb_mm${i});\n`);
  tb += `        $display("@DONE %0d %0d", tb_samples, tb_errors);\n        $finish;\n    end\n\n`;
  tb += `    initial begin\n        #10000000;\n        $display("@TIMEOUT");\n        $finish;\n    end\nendmodule\n`;
  return tb;
}

function parseTbOutput(text, info) {
  const ins = info.inputs, outs = info.outputs;
  const rows = []; const perOutput = {}; let done = null; const userLines = [];
  const lines = (text || '').split('\n');
  for (const line of lines) {
    if (line.startsWith('@S ')) {
      const [head, tail] = line.slice(3).split(' | ');
      const h = head.trim().split(/\s+/);
      const t = (tail || '').trim().split(/\s+/).filter(Boolean);
      const row = { n: +h[0], phase: +h[1], mismatch: h[2] === '1', time: +h[3], inputs: {}, yours: {}, ref: {}, bad: {} };
      ins.forEach((p, i) => row.inputs[p.name] = h[4 + i]);
      outs.forEach((o, i) => {
        row.yours[o.name] = t[2 * i]; row.ref[o.name] = t[2 * i + 1];
        row.bad[o.name] = bitsDiffer(t[2 * i], t[2 * i + 1]);
      });
      rows.push(row);
    } else if (line.startsWith('@OUT ')) {
      const [, name, n] = line.split(/\s+/); perOutput[name] = +n;
    } else if (line.startsWith('@DONE ')) {
      const [, s, e] = line.split(/\s+/); done = { samples: +s, errors: +e };
    } else if (line.trim() && !line.startsWith('@TIMEOUT') && !/^VCD info|dumpfile/.test(line)) {
      userLines.push(line);
    }
  }
  return { rows, perOutput, done, timedOut: /@TIMEOUT/.test(text || ''), userLines };
}

function bitsDiffer(u, r) {
  if (!u || !r) return false;
  const w = Math.max(u.length, r.length);
  u = u.padStart(w, '0'); r = r.padStart(w, '0');
  for (let i = 0; i < w; i++) { const rb = r[i].toLowerCase(); if ((rb === '0' || rb === '1') && u[i].toLowerCase() !== rb) return true; }
  return false;
}

// Turn Icarus messages into something a student can act on
function explainCompileError(log, userTop) {
  const hints = [];
  const L = log || '';
  if (/port ``?(\w+)'' is not a port of uut|port (\w+) is not a port of uut/i.test(L)) {
    const m = L.match(/port ``?(\w+)''? is not a port of uut/i); hints.push(`הפורט '${m ? m[1] : ''}' חסר במודול שלך. בדוק שהשמות זהים בדיוק לדרישה במשימה.`);
  }
  if (/Unknown module type:\s*(\w+)/.test(L)) { const m = L.match(/Unknown module type:\s*(\w+)/); hints.push(`המודול '${m[1].replace(/__ref$/, '')}' לא מוגדר. צריך להגדיר אותו (module ${m[1].replace(/__ref$/, '')} ...) או לבדוק את האיות.`); }
  if (/is not a valid l-value/.test(L)) hints.push('השמה בתוך always מותרת רק ל-reg. הגדר את האות כ-output reg / reg.');
  if (/Unable to bind wire\/reg\/memory `?(\w+)/.test(L)) { const m = L.match(/Unable to bind wire\/reg\/memory `?(\w+)/); hints.push(`האות '${m[1]}' לא הוגדר. הוסף הגדרת wire/reg או בדוק את האיות.`); }
  if (/syntax error/i.test(L)) hints.push('שגיאת תחביר: בדוק ; בסוף כל פקודה, begin/end תואמים, ו-endmodule בסוף.');
  if (/reg .* cannot be driven by primitives or continuous assignment/i.test(L)) hints.push("אי אפשר לבצע assign ל-reg. השתמש ב-wire (output) או בבלוק always.");
  return hints;
}

class SimulationManager {
  constructor() {
    this.worker = null;
    this.pending = new Map();
    this.reqId = 0;
  }

  ensureWorker() {
    if (this.worker || typeof Worker === 'undefined') return this.worker;
    try {
      this.worker = new Worker('js/verilog_worker.js', { type: 'module' });
      this.worker.onmessage = (e) => this.onMessage(e);
      this.worker.onerror = (err) => {
        console.warn('Icarus Verilog worker error:', err);
        for (const [id, req] of this.pending) req.resolve({ success: false, status: 'Engine Error', logs: 'WebAssembly engine failed to start: ' + (err.message || 'unknown error') });
        this.pending.clear();
        this.resetWorker();
      };
    } catch (e) {
      console.warn('Cannot start the WebAssembly worker:', e);
      this.worker = null;
    }
    return this.worker;
  }

  resetWorker() { try { this.worker && this.worker.terminate(); } catch (e) { } this.worker = null; }

  onMessage(e) {
    const { id, type, message } = e.data;
    const req = this.pending.get(id);
    if (!req) return;
    if (type === 'status') { req.onStatus && req.onStatus(message); return; }
    this.pending.delete(id);
    req.resolve(e.data);
  }

  runWorker(files, onProgress) {
    const worker = this.ensureWorker();
    if (!worker) return Promise.resolve({ success: false, status: 'Engine Error', logs: 'This browser cannot run Web Workers.' });
    const id = `sim_${++this.reqId}`;
    return new Promise(resolve => {
      let timer = setTimeout(() => fail('טעינת המהדר של Verilog לקחה יותר מדי זמן. בדוק את החיבור לאינטרנט ונסה שוב.'), 90000);
      const fail = (msg) => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        this.resetWorker(); // the only way to stop a runaway simulation
        resolve({ success: false, status: 'Timeout', logs: msg });
      };
      this.pending.set(id, {
        resolve: (r) => { clearTimeout(timer); resolve(r); },
        onStatus: (msg) => {
          onProgress && onProgress(msg);
          if (/Running simulation/.test(msg)) { clearTimeout(timer); timer = setTimeout(() => fail('הסימולציה נעצרה אחרי 20 שניות. כנראה יש בתכנון לולאה צירופית (אות שתלוי בעצמו) או מעגל שלא מתייצב.'), 20000); }
        }
      });
      worker.postMessage({ id, files, generation: '2012' });
    });
  }

  async simulate(userCode, lesson, onProgress) {
    userCode = normalizeSource(userCode);
    const ref = buildReference(lesson);
    const info = ref.info;
    const notes = [];

    // Which of the student's modules is the design under test?
    let userTop = info.top;
    let userPorts = null;
    if (window.VLog) {
      try {
        const deps = getHelperDependencies(userCode);
        const d = window.VLog.build([{ name: 'design.v', code: userCode }, ...deps.map(x => ({ name: x.name, code: x.code }))], { top: info.top });
        userTop = d.topName;
        userPorts = { inputs: d.inputs.map(n => n.local), outputs: d.outputs.map(n => n.local), widths: Object.fromEntries([...d.inputs, ...d.outputs].map(n => [n.local, n.w])) };
        if (userTop !== info.top && userTop !== 'top_module') notes.push(`המשימה מבקשת מודול בשם '${info.top}'; נבדק המודול '${userTop}'.`);
        (d.warnings || []).forEach(w => notes.push(`שורה ${w.line}: ${w.msg}`));
      } catch (e) { /* Icarus will report the real error */ }
    }
    if (!userPorts) {
      const names = [...stripComments(userCode).matchAll(/\bmodule\s+([A-Za-z_]\w*)/g)].map(m => m[1]);
      if (!names.length) {
        return this.compileError(`# ** Error: design.v: no 'module ... endmodule' found\n`, ['הקוד חייב להכיל module ... endmodule.'], info);
      }
      if (!names.includes(info.top)) userTop = names.length === 1 ? names[0] : names[names.length - 1];
    }
    if (userPorts) {
      const missing = [...info.inputs, ...info.outputs].filter(p => !userPorts.inputs.includes(p.name) && !userPorts.outputs.includes(p.name));
      if (missing.length) {
        const list = missing.map(p => `${info.inputs.includes(p) ? 'input' : 'output'} ${p.w > 1 ? `[${p.w - 1}:0] ` : ''}${p.name}`).join(', ');
        return this.compileError(`# ** Error: module '${userTop}' is missing port(s): ${list}\n`, [`חסרים פורטים במודול: ${list}. השמות והרוחבים צריכים להתאים לדרישה.`], info);
      }
      const wrongDir = info.inputs.filter(p => userPorts.outputs.includes(p.name)).concat(info.outputs.filter(p => userPorts.inputs.includes(p.name)));
      if (wrongDir.length) return this.compileError(`# ** Error: wrong port direction: ${wrongDir.map(p => p.name).join(', ')}\n`, [`כיוון הפורט שגוי (input/output): ${wrongDir.map(p => p.name).join(', ')}`], info);
      [...info.inputs, ...info.outputs].forEach(p => { if (userPorts.widths[p.name] !== p.w) notes.push(`הפורט '${p.name}' ברוחב ${userPorts.widths[p.name]} ביט, והמשימה מצפה ל-${p.w} ביט.`); });
    }

    const tb = generateTestbench(info, lesson, userTop);
    const files = [
      ...getHelperDependencies(userCode).map(d => ({ name: d.name, src: d.code })),
      { name: 'design.v', src: userCode },
      { name: 'reference.v', src: ref.code },
      { name: 'tb.v', src: tb }
    ];
    const r = await this.runWorker(files, onProgress);

    if (r.status === 'Compile Error') return this.compileError(r.logs, explainCompileError(r.logs, userTop), info);
    if (!r.success) {
      return { engine: 'Icarus Verilog (WASM)', isWasm: true, passed: false, status: r.status === 'Timeout' ? 'Timeout' : 'Engine Error', log: r.logs || '', vcd: null, rows: [], info, notes, mismatches: 0, totalSamples: 0 };
    }
    const parsed = parseTbOutput(r.logs, info);
    const done = parsed.done;
    const passed = !!done && done.errors === 0 && !parsed.timedOut;
    const shownLog = [
      r.compileWarnings ? '[compiler warnings]\n' + r.compileWarnings : '',
      parsed.userLines.length ? parsed.userLines.join('\n') : '',
      done ? `# ${done.samples} samples checked against the reference, ${done.errors} mismatching` : '# Simulation did not finish',
      ...Object.entries(parsed.perOutput).filter(([, n]) => n > 0).map(([k, n]) => `#   ${k}: ${n} mismatching samples`)
    ].filter(Boolean).join('\n');
    return {
      engine: 'Icarus Verilog (WASM)', isWasm: true, passed,
      status: passed ? 'Success' : (parsed.timedOut || !done ? 'Timeout' : 'Incorrect'),
      log: shownLog, vcd: r.vcd, rows: parsed.rows, perOutput: parsed.perOutput, info, notes,
      mismatches: done ? done.errors : 0, totalSamples: done ? done.samples : 0, truthTable: !info.sequential && !info.inputs.some(p => p.role === 'clock') && info.inputs.reduce((s, p) => s + p.w, 0) <= TB_TRUTH_TABLE_BITS
    };
  }

  compileError(log, hints, info) {
    return { engine: 'Icarus Verilog (WASM)', isWasm: true, passed: false, status: 'Compile Error', log, hints: hints || [], vcd: null, rows: [], info, notes: [], mismatches: 0, totalSamples: 0 };
  }

  testSolution(userCode, lesson, onProgress) { return this.simulate(userCode, lesson, onProgress); }
}

window.Simulator = new SimulationManager();
// Code pasted from documents or chats can carry characters that Icarus rejects
function normalizeSource(code) {
  return String(code == null ? '' : code)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/g, ' ')
    .replace(/[\u200b-\u200d\u2060\ufeff\u200e\u200f\u202a-\u202e]/g, '')
    .replace(/[\u2018\u2019\u201b\u2032]/g, "'")
    .replace(/[\u201c\u201d\u201f\u2033]/g, '"')
    .replace(/[\u2013\u2014\u2212]/g, '-');
}

window.SimHelpers = { normalizeSource, generateTestbench, parseTbOutput, buildReference, getHelperDependencies, describeDesign, explainCompileError };
