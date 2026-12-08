// Standalone wasm-bindgen glue extracted from /assets/index-CyTZheoy.js
// exposes: init(), createDecodeRequest(url, key) -> Uint8Array, parseDecodeResponse(bytes) -> DecoderResult
const fs = require("fs");

let H = 0, y, K = null;

const Q = new TextEncoder();
const ve = typeof FinalizationRegistry > "u"
  ? { register: () => {}, unregister: () => {} }
  : new FinalizationRegistry((e) => y.__wbg_decoderesult_free(e >>> 0, 1));

function W(e) { const t = y.__externref_table_alloc(); return y.__wbindgen_externrefs.set(t, e), t; }
function _e(e, t) { return e = e >>> 0, V().subarray(e / 1, e / 1 + t); }
function J(e, t) { return e = e >>> 0, bt(e, t); }
function V() { return (K === null || K.byteLength === 0) && (K = new Uint8Array(y.memory.buffer)), K; }
function U(e, t) { try { return e.apply(this, t); } catch (r) { const n = W(r); y.__wbindgen_exn_store(n); } }
function ee(e) { return e == null; }
function mt(e, t) { const r = t(e.length * 1, 1) >>> 0; return V().set(e, r / 1), H = e.length, r; }

function we(e, t, r) {
  if (r === void 0) {
    const l = Q.encode(e), c = t(l.length, 1) >>> 0;
    return V().subarray(c, c + l.length).set(l), H = l.length, c;
  }
  let n = e.length, o = t(n, 1) >>> 0;
  const s = V();
  let i = 0;
  for (; i < n; i++) { const l = e.charCodeAt(i); if (l > 127) break; s[o + i] = l; }
  if (i !== n) {
    i !== 0 && (e = e.slice(i)), o = r(o, n, n = i + e.length * 3, 1) >>> 0;
    const l = V().subarray(o + i, o + n), c = Q.encodeInto(e, l);
    i += c.written, o = r(o, n, i, 1) >>> 0;
  }
  return H = i, o;
}

function ht(e) { const t = y.__wbindgen_externrefs.get(e); return y.__externref_table_dealloc(e), t; }
let ne = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
ne.decode();
const yt = 2146435072;
let de = 0;
function bt(e, t) {
  return de += t, de >= yt && (ne = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true }), ne.decode(), de = t), ne.decode(V().subarray(e, e + t));
}

function imports() {
  return {
    __proto__: null,
    "./web_app_wasm_bg.js": {
      __proto__: null,
      __wbg___wbindgen_is_function_0095a73b8b156f76: (t) => typeof t == "function",
      __wbg___wbindgen_is_object_5ae8e5880f2c1fbd: (t) => { const r = t; return typeof r == "object" && r !== null; },
      __wbg___wbindgen_is_string_cd444516edc5b180: (t) => typeof t == "string",
      __wbg___wbindgen_is_undefined_9e4d92534c42d778: (t) => t === void 0,
      __wbg___wbindgen_throw_be289d5034ed271b: (t, r) => { throw new Error(J(t, r)); },
      __wbg_call_389efe28435a9388: function () { return U((t, r) => t.call(r), arguments); },
      __wbg_call_4708e0c13bdc8e95: function () { return U((t, r, n) => t.call(r, n), arguments); },
      __wbg_crypto_86f2631e91b51511: (t) => t.crypto,
      __wbg_getRandomValues_b3f15fcbfabb0f8b: function () { return U((t, r) => { t.getRandomValues(r); }, arguments); },
      __wbg_length_32ed9a279acd054c: (t) => t.length,
      __wbg_msCrypto_d562bbe83e0d4b91: (t) => t.msCrypto,
      __wbg_new_no_args_1c7c842f08d00ebb: (t, r) => new Function(J(t, r)),
      __wbg_new_with_length_a2c39cbe88fd8ff1: (t) => new Uint8Array(t >>> 0),
      __wbg_node_e1f24f89a7336c2e: (t) => t.node,
      __wbg_now_a3af9a2f4bbaa4d1: () => Date.now(),
      __wbg_process_3975fd6c72f520aa: (t) => t.process,
      __wbg_prototypesetcall_bdcdcc5842e4d77d: (t, r, n) => { Uint8Array.prototype.set.call(_e(t, r), n); },
      __wbg_randomFillSync_f8c153b79f285817: function () { return U((t, r) => { t.randomFillSync(r); }, arguments); },
      __wbg_require_b74f47fc2d022fd6: function () { return U(() => module.require, arguments); },
      __wbg_static_accessor_GLOBAL_12837167ad935116: () => { const t = typeof global > "u" ? null : global; return ee(t) ? 0 : W(t); },
      __wbg_static_accessor_GLOBAL_THIS_e628e89ab3b1c95f: () => { const t = typeof globalThis > "u" ? null : globalThis; return ee(t) ? 0 : W(t); },
      __wbg_static_accessor_SELF_a621d3dfbb60d0ce: () => { const t = typeof self > "u" ? null : self; return ee(t) ? 0 : W(t); },
      __wbg_static_accessor_WINDOW_f8727f0cf888e0bd: () => { const t = typeof window > "u" ? null : window; return ee(t) ? 0 : W(t); },
      __wbg_subarray_a96e1fef17ed23cb: (t, r, n) => t.subarray(r >>> 0, n >>> 0),
      __wbg_versions_4e31226f5e8dc909: (t) => t.versions,
      __wbindgen_cast_0000000000000001: (t, r) => _e(t, r),
      __wbindgen_cast_0000000000000002: (t, r) => J(t, r),
      __wbindgen_init_externref_table: () => {
        const t = y.__wbindgen_externrefs, r = t.grow(4);
        t.set(0, void 0), t.set(r + 0, void 0), t.set(r + 1, null), t.set(r + 2, true), t.set(r + 3, false);
      }
    }
  };
}

class DecoderResult {
  static __wrap(t) {
    t = t >>> 0;
    const r = Object.create(DecoderResult.prototype);
    return r.__wbg_ptr = t, ve.register(r, r.__wbg_ptr, r), r;
  }
  __destroy_into_raw() { const t = this.__wbg_ptr; return this.__wbg_ptr = 0, ve.unregister(this), t; }
  free() { const t = this.__destroy_into_raw(); y.__wbg_decoderesult_free(t, 0); }
  get code() { return y.decoderesult_code(this.__wbg_ptr); }
  get data() { let t, r; try { const n = y.decoderesult_data(this.__wbg_ptr); return t = n[0], r = n[1], J(n[0], n[1]); } finally { y.__wbindgen_free(t, r, 1); } }
  get error_code() { return y.decoderesult_error_code(this.__wbg_ptr); }
  get msg() { let t, r; try { const n = y.decoderesult_msg(this.__wbg_ptr); return t = n[0], r = n[1], J(n[0], n[1]); } finally { y.__wbindgen_free(t, r, 1); } }
}

class SignatureHeaders {
  static __wrap(t) {
    t = t >>> 0;
    const r = Object.create(SignatureHeaders.prototype);
    return r.__wbg_ptr = t, r;
  }
  free() { y.__wbg_signatureheaders_free(this.__wbg_ptr >>> 0, 0); }
  get aid() { return take(y.signatureheaders_aid(this.__wbg_ptr)); }
  get ave() { return take(y.signatureheaders_ave(this.__wbg_ptr)); }
  get nonc() { return take(y.signatureheaders_nonc(this.__wbg_ptr)); }
  get sign() { return take(y.signatureheaders_sign(this.__wbg_ptr)); }
  get time() { return take(y.signatureheaders_time(this.__wbg_ptr)); }
}

function take(pair) {
  const p = pair[0], l = pair[1];
  const s = J(p, l);
  y.__wbindgen_free(p, l, 1);
  return s;
}

function ft(e, t) {
  const r = we(e, y.__wbindgen_malloc, y.__wbindgen_realloc), n = H,
        o = we(t, y.__wbindgen_malloc, y.__wbindgen_realloc), s = H,
        i = y.create_decode_request(r, n, o, s);
  const l = _e(i[0], i[1]).slice();
  return y.__wbindgen_free(i[0], i[1] * 1, 1), l;
}

function pt(e) {
  const t = mt(e, y.__wbindgen_malloc), r = H, n = y.parse_decode_response(t, r);
  if (n[2]) throw ht(n[1]);
  return DecoderResult.__wrap(n[0]);
}

function signatureHeaders() {
  const r = y.get_signature_headers();
  return SignatureHeaders.__wrap(r);
}

let inited = false;
const path = require("path");
function defaultWasm() {
  for (const n of ["web_app_wasm_bg.wasm", "web_app_wasm_bg-Bxwbrgev.wasm"]) {
    const p = path.join(__dirname, "assets", n);
    if (fs.existsSync(p)) return p;
  }
  return path.join(__dirname, "assets", "web_app_wasm_bg.wasm");
}
async function init(wasmPath) {
  if (inited) return y;
  const buf = fs.readFileSync(wasmPath || defaultWasm());
  const { instance } = await WebAssembly.instantiate(buf, imports());
  y = instance.exports, K = null, y.__wbindgen_start();
  inited = true;
  return y;
}

async function createDecodeRequest(url, key) { await init(); return new Uint8Array(ft(url, key)); }
async function parseDecodeResponse(bytes) { await init(); return pt(bytes); }

module.exports = { init, createDecodeRequest, parseDecodeResponse, signatureHeaders };
