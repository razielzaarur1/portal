/* ==========================================================================
   VeriLearn WebAssembly Icarus Verilog Worker (verilog_worker.js)
   Runs ivlpp -> ivl -> vvp entirely in the browser via WebAssembly (100% Client-Side).
   ========================================================================== */

import initIvlpp from '../wasm/ivlpp.js';
import initIvl   from '../wasm/ivl.js';
import initVvp   from '../wasm/vvp.js';

// Cache WASM binary ArrayBuffers in Worker memory for blazing fast repeated compilations
const wasmCache = {};

async function loadWasmBinary(name) {
  if (wasmCache[name]) {
    return wasmCache[name];
  }

  // Resolve absolute URL reliably across all browser / mobile / iframe environments
  const wasmUrl = new URL(`../wasm/${name}`, import.meta.url).href;
  
  try {
    const res = await fetch(wasmUrl);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} while fetching ${wasmUrl}`);
    }
    const buf = await res.arrayBuffer();
    wasmCache[name] = buf;
    return buf;
  } catch (err) {
    throw new Error(`Failed to load WebAssembly binary ${name} from ${wasmUrl}: ${err && err.message ? err.message : err}`);
  }
}

function sanitize(str) {
  if (!str) return '';
  return str.replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, ' ')
            .replace(/[\u200B-\u200D\uFEFF]/g, '')
            .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
            .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"');
}

const ivlConf = (generation = '2012') => `basedir:/
module:system.vpi
generation:${generation}
generation:no-specify
out:/out.vvp
iwidth:32
widthcap:65536
functor:cprop
functor:nodangle
flag:DLL=vvp.tgt
`;

async function runPreprocessing(files) {
  const wasmBinary = await loadWasmBinary('ivlpp.wasm');
  const code = [];
  const m = await initIvlpp({
    wasmBinary,
    print: s => code.push(s),
    printErr: () => {}
  });

  const args = ['-L'];
  for (const f of files) {
    const filename = '/' + f.name;
    const content = f.src.endsWith('\n') ? f.src : f.src + '\n';
    m.FS.writeFile(filename, content);
    args.push(filename);
  }

  m.callMain(args);
  return code.join('\n') + '\n';
}

async function runCompilation(preprocessedSrc, generation = '2012') {
  const wasmBinary = await loadWasmBinary('ivl.wasm');
  const err = [];
  const m = await initIvl({
    wasmBinary,
    print: () => {},
    printErr: s => err.push(s)
  });

  m.FS.writeFile('/ivl.conf', ivlConf(generation));
  m.FS.writeFile('/src.v', preprocessedSrc);
  m.callMain(['-C/ivl.conf', '--', '/src.v']);

  let vvp = null;
  try {
    vvp = m.FS.readFile('/out.vvp');
  } catch (e) {
    // Compile error
  }

  const cleanErr = err.filter(l => !/system\.vpi|dynamic linking not enabled/.test(l)).join('\n');
  return { vvp, err: cleanErr };
}

async function runSimulation(vvpBytes) {
  const wasmBinary = await loadWasmBinary('vvp.wasm');
  const out = [];
  const m = await initVvp({
    wasmBinary,
    print: s => out.push(s),
    printErr: s => out.push(s)
  });

  m.FS.writeFile('/sim.vvp', vvpBytes);
  m.callMain(['/sim.vvp']);

  let vcd = null;
  try {
    vcd = m.FS.readFile('/dump.vcd', { encoding: 'utf8' });
  } catch (e) {
    // VCD optional
  }

  return {
    out: out.join('\n'),
    vcd
  };
}

self.onmessage = async function(e) {
  const { id, generation = '2012' } = e.data;
  let files = e.data.files;
  if (!files) { // legacy message shape
    files = [...(e.data.dependencies || []).map(d => ({ name: d.name, src: d.code })),
             { name: 'design.v', src: e.data.userCode || '' }, { name: 'tb.v', src: e.data.testbenchCode || '' }];
  }

  try {
    self.postMessage({ id, type: 'status', message: 'Preprocessing Verilog sources...' });
    const clean = files.filter(f => f && f.name && typeof f.src === 'string')
                       .map(f => ({ name: f.name.endsWith('.v') ? f.name : f.name + '.v', src: sanitize(f.src) }));
    const preprocessed = await runPreprocessing(clean);

    self.postMessage({ id, type: 'status', message: 'Compiling with Icarus Verilog...' });
    const comp = await runCompilation(preprocessed, generation);

    if (!comp.vvp) {
      self.postMessage({ id, type: 'result', success: false, status: 'Compile Error',
        logs: comp.err || 'Compilation failed with syntax or elaboration errors.', vcd: null });
      return;
    }

    self.postMessage({ id, type: 'status', message: 'Running simulation...' });
    const sim = await runSimulation(comp.vvp);

    // Pass/fail is decided by the caller from the test bench's own counters.
    self.postMessage({ id, type: 'result', success: true, status: 'Done',
      logs: sim.out, compileWarnings: comp.err || '', vcd: sim.vcd });
  } catch (err) {
    self.postMessage({ id, type: 'result', success: false, status: 'Engine Error',
      logs: `Simulation engine error:\n${err && err.message ? err.message : err}`, vcd: null });
  }
};
