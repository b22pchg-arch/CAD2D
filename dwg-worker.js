/* DWG Sketch PWA V0.22.19 FIX1 - direct DWG reader + color/text parity adapter.
 * LibreDWG WebAssembly is loaded in this Worker, so parsing never calls a desktop converter.
 * Upstream: @mlightcad/libredwg-web 0.7.9 (GPL-3.0)
 */
import { Dwg_File_Type, LibreDwg } from './vendor/libredwg-web-0.7.9/dist/libredwg-web.js';
import './vietnamese-text-normalizer-v02253.js';

const DWG_WORKER_VERSION = '0.22.22';
const DWG_ENGINE_VERSION = '0.7.9';
const DWG_ENGINE_PACKAGE = '@mlightcad/libredwg-web';
const DWG_ENGINE_SOURCE = 'local-vendor';
const DWG_ENGINE_WASM_BASE = new URL('./vendor/libredwg-web-0.7.9/wasm', self.location.href).href.replace(/\/$/, '');
const DWG_ENGINE_INFO = Object.freeze({
  workerVersion: DWG_WORKER_VERSION,
  engineVersion: DWG_ENGINE_VERSION,
  enginePackage: DWG_ENGINE_PACKAGE,
  engineSource: DWG_ENGINE_SOURCE,
  engineBase: DWG_ENGINE_WASM_BASE
});

let enginePromise = null;
const DEG = 180 / Math.PI;

function postProgress(stage, message, percent) {
  self.postMessage({ type: 'progress', stage, message, percent });
}

async function getEngine() {
  if (!enginePromise) {
    postProgress('engine', 'Đang nạp bộ đọc DWG WebAssembly…', 5);
    enginePromise = LibreDwg.create(DWG_ENGINE_WASM_BASE);
  }
  return enginePromise;
}

const n = (value, fallback = 0) => {
  const out = Number(value);
  return Number.isFinite(out) ? out : fallback;
};
const p2 = (value) => ({ x: n(value?.x ?? value?.X), y: n(value?.y ?? value?.Y) });
const upper = (value) => String(value ?? '').trim().toUpperCase();
function normalizeDrawingUnitWorker(code){const v=Math.trunc(Number(code));return v===0?'Unitless':v===4?'mm':v===5?'cm':v===6?'m':'mm'}
function detectDrawingUnitWorker(database,meta){const candidates=[meta?.insunits,meta?.INSUNITS,database?.insunits,database?.INSUNITS,database?.header?.insunits,database?.header?.INSUNITS,database?.header_vars?.insunits,database?.header_vars?.INSUNITS,database?.headerVars?.insunits,database?.headerVars?.INSUNITS,database?.variables?.insunits,database?.variables?.INSUNITS];for(const value of candidates){if(value!==undefined&&value!==null&&String(value).trim()!=='')return normalizeDrawingUnitWorker(value)}return'mm'}
const clonePoint = (p) => ({ x: n(p?.x), y: n(p?.y) });
const int = (value, fallback = 0) => Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : fallback;

function isClosedLwPolyline(entity) {
  const flag = int(entity?.flag);
  // libredwg-web 0.7.9 exposes the DWG LWPOLYLINE closed state in bit 512.
  // Keep bit 1 and explicit booleans as compatibility fallbacks for other sources.
  return entity?.closed === true || entity?.isClosed === true || (flag & 512) !== 0 || (flag & 1) !== 0;
}

function rawNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'object') value = value.rgb ?? value.color ?? value.value ?? value.data ?? null;
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    if (/^(?:0x)?[0-9a-f]{6,8}$/i.test(text) && /[a-f]/i.test(text)) return parseInt(text.replace(/^0x/i, ''), 16) >>> 0;
  }
  const out = Number(value);
  return Number.isFinite(out) ? (Math.trunc(out) >>> 0) : null;
}
function argbFromRgb(rgb) {
  const value = rawNumber(rgb);
  return value === null ? null : ((0xff000000 | (value & 0xffffff)) >>> 0);
}
function methodName(value) {
  const text = String(value ?? '').toLowerCase();
  const number = Number(value);
  if (number === 4 || text.includes('true')) return 'TrueColor';
  if (number === 3 || text.includes('aci')) return 'Aci';
  if (number === 2 || text.includes('byblock')) return 'ByBlock';
  if (number === 1 || text.includes('bylayer')) return 'ByLayer';
  return '';
}
function unwrapDyn(value) {
  if (value && typeof value === 'object' && 'data' in value) return value.data;
  if (value && typeof value === 'object' && 'value' in value && Object.keys(value).length <= 3) return value.value;
  return value;
}
function handleKey(value) {
  if (value === undefined || value === null) return '';
  if (Array.isArray(value)) return value.map(x => int(x)).join(':');
  if (typeof value === 'object') return handleKey(value.handle ?? value.value ?? value.id ?? '');
  return String(value).trim().toUpperCase();
}

function rawDwgHandleKey(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') return rawDwgHandleKey(value.value ?? value.handle ?? value.id ?? '');
  if (typeof value === 'bigint') return value.toString(16).toUpperCase();
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.trunc(value).toString(16).toUpperCase();
  return handleKey(value);
}

/* libredwg-web <= 0.7.9 may lose old-format layer ACI colors while converting
 * the raw DWG database. Read the original LAYER/STYLE objects through the
 * exposed WASM API when it is available, then use the converted database only
 * for geometry. All calls are feature-detected so newer engines remain valid. */
function extractRawCadTables(engine, dwgPtr) {
  const api = engine?.instance || engine;
  const fn = name => typeof api?.[name] === 'function' ? api[name].bind(api) :
    (typeof engine?.[name] === 'function' ? engine[name].bind(engine) : null);
  const getCount = fn('dwg_get_num_objects'), getObject = fn('dwg_get_object');
  const getType = fn('dwg_object_get_fixedtype'), toTio = fn('dwg_object_to_object_tio');
  const toEntity = fn('dwg_object_to_entity'), getEntityColor = fn('dwg_object_entity_get_color_object');
  const getEntityHandle = fn('dwg_object_entity_get_handle_object');
  const dynValue = fn('dwg_dynapi_entity_value');
  const result = { layers: new Map(), styles: new Map(), entityColors: new Map(), usedRawApi: false, error: '' };
  if (!getCount || !getObject || !getType || !toTio || !dynValue) return result;
  try {
    const count = Math.max(0, Math.min(10_000_000, int(getCount(dwgPtr))));
    for (let i = 0; i < count; i++) {
      const objectPtr = getObject(dwgPtr, i);
      if (!objectPtr) continue;
      const fixedType = int(getType(objectPtr));
      // Preserve entity TrueColor before the high-byte method marker is discarded by
      // libredwg-web's converted JS database. Store only packed C2 colors, keyed by
      // the DWG handle, so normal ACI/ByLayer entities keep the fast converter path.
      if (toEntity && getEntityColor && getEntityHandle) {
        try {
          const entityPtr = toEntity(objectPtr);
          if (entityPtr) {
            const rawEntityColor = getEntityColor(entityPtr);
            const packed = rawNumber(rawEntityColor?.rgb);
            const packedMethod = packed === null ? -1 : ((packed >>> 24) & 0xff);
            if (packedMethod === 0xc2 || int(rawEntityColor?.method, -1) === 0xc2) {
              const key = rawDwgHandleKey(getEntityHandle(entityPtr));
              if (key) result.entityColors.set(key, {
                index: int(rawEntityColor?.index, NaN), method: int(rawEntityColor?.method, NaN),
                rgb: packed, flag: int(rawEntityColor?.flag, 0), handle: key
              });
            }
          }
        } catch { /* some non-entity object types do not expose an entity TIO */ }
      }
      if (fixedType !== 51 && fixedType !== 53) continue; // LAYER / STYLE
      const tio = toTio(objectPtr);
      if (!tio) continue;
      const read = field => {
        try { return unwrapDyn(dynValue(tio, field)); } catch { return undefined; }
      };
      if (fixedType === 51) {
        const name = String(read('name') ?? '').trim();
        if (!name) continue;
        const color = read('color');
        result.layers.set(upper(name), {
          name,
          index: int(color?.index, NaN),
          method: int(color?.method, NaN),
          rgb: rawNumber(color?.rgb),
          handle: handleKey(read('handle'))
        });
      } else {
        const name = String(read('name') ?? '').trim();
        if (!name) continue;
        result.styles.set(upper(name), {
          name,
          fontFile: String(read('font_file') ?? read('font') ?? '').trim(),
          bigFontFile: String(read('bigfont_file') ?? read('bigfont') ?? '').trim(),
          widthFactor: rawNumber(read('width_factor') ?? read('widthFactor')),
          obliqueAngle: rawNumber(read('oblique_angle') ?? read('obliqueAngle')),
          handle: handleKey(read('handle'))
        });
      }
    }
    result.usedRawApi = result.layers.size > 0 || result.styles.size > 0 || result.entityColors.size > 0;
  } catch (error) {
    result.error = error?.message || String(error);
  }
  return result;
}

function normalizeCadColor(colorIndex, color, kind = 'entity', rawColor = null, reportedMethod = null) {
  let ci = int(colorIndex, kind === 'layer' ? 7 : 256);
  const off = kind === 'layer' && ci < 0;
  ci = Math.abs(ci);
  const declared = methodName(reportedMethod);
  const packageRgb = rawNumber(color);
  const packedMethod = packageRgb === null ? -1 : ((packageRgb >>> 24) & 0xff);
  const packageLow = packageRgb === null ? null : (packageRgb & 0xffffff);
  const rawPacked = rawNumber(rawColor?.rgb);
  const rawPackedMethod = rawPacked === null ? -1 : ((rawPacked >>> 24) & 0xff);
  const rawMethod = Number.isFinite(Number(rawColor?.method)) ? int(rawColor.method) : rawPackedMethod;
  const rawIndex = Number.isFinite(Number(rawColor?.index)) ? Math.abs(int(rawColor.index)) : null;
  const rawLow = rawPacked === null ? null : (rawPacked & 0xffffff);
  const make = (method, index, rgb, reason) => ({
    colorIndex: index, trueColorArgb: rgb === null ? null : argbFromRgb(rgb), colorMethod: method,
    sourceColorReason: reason, sourceColorRaw: packageRgb, sourceColorIndex: ci, isOff: off
  });

  // Exact raw DWG color has priority over the converter's synthesized fields.
  if (rawMethod === 0xc3 || rawPackedMethod === 0xc3) {
    const aci = (rawLow & 0xff) || rawIndex;
    if (aci >= 1 && aci <= 255) return make('Aci', aci, null, 'raw-dwg-method-c3');
  }
  if (rawMethod === 0xc2 || rawPackedMethod === 0xc2) return make('TrueColor', 256, rawLow, 'raw-dwg-method-c2');
  if ((rawMethod === 0 || !Number.isFinite(rawMethod)) && rawIndex >= 1 && rawIndex <= 255) return make('Aci', rawIndex, null, 'raw-dwg-old-aci-index');

  if (declared === 'TrueColor' && packageLow !== null) return make('TrueColor', 256, packageLow, 'reported-truecolor');
  if (declared === 'Aci' && ci >= 1 && ci <= 255) return make('Aci', ci, null, 'reported-aci');
  if (declared === 'ByBlock' && kind !== 'layer') return make('ByBlock', 0, null, 'reported-byblock');
  if (declared === 'ByLayer' && kind !== 'layer') return make('ByLayer', 256, null, 'reported-bylayer');

  // FIX V0.18.19-FIX1: libredwg-web may expose both colorIndex and a packed
  // C2/C3 color value. The packed DWG method is authoritative; otherwise a real
  // TrueColor can be flattened incorrectly to ACI 1..255.
  if (packedMethod === 0xc3) {
    const aci = packageLow & 0xff;
    if (aci >= 1 && aci <= 255) return make('Aci', aci, null, 'packed-method-c3');
  }
  if (packedMethod === 0xc2) return make('TrueColor', 256, packageLow, 'packed-method-c2');
  if (ci >= 1 && ci <= 255) return make('Aci', ci, null, 'color-index');

  // Some libredwg-web versions expose an ACI as a small integer in `color`.
  if (packageRgb !== null && packageRgb >= 1 && packageRgb <= 255) return make('Aci', packageRgb, null, 'small-color-value-as-aci');

  if (kind !== 'layer' && ci === 0) return make('ByBlock', 0, null, 'color-index-byblock');
  if (kind !== 'layer' && ci === 256) return make('ByLayer', 256, null, 'color-index-bylayer');

  // A layer cannot itself be BYLAYER. White is the safest adaptive fallback
  // when the converter has replaced an unknown old ACI with 0xFFFFFF.
  if (kind === 'layer' && ci === 256 && packageRgb === 0xffffff) return make('Aci', 7, null, 'converter-default-white-fallback');
  if (kind === 'layer' && packageLow !== null && packageLow > 255) return make('TrueColor', 256, packageLow, 'layer-rgb-fallback');
  if (kind === 'layer') return make('Aci', 7, null, 'layer-default-aci7');
  if (packageLow !== null && packageLow > 255) return make('TrueColor', 256, packageLow, 'entity-rgb-fallback');
  return make('ByLayer', 256, null, 'entity-default-bylayer');
}

// FIX V0.18.19-FIX1: libredwg-web 0.7.9 / LibreDWG AC1032 can expose
// MTEXT extents with width/height semantics reversed. Resolve the vertical extent
// by comparing both candidates with AutoCAD's nominal 3-on-5 line-height model,
// then use the other candidate as horizontal extent. This is deliberately confined
// to the browser DWG adapter; the native C# importer keeps its own validated path.
function resolveWebMTextExtentsV02219(entity, decodedText, transformedScale) {
  const scale = Math.max(1e-18, Math.abs(n(transformedScale, 1)));
  const h0 = Math.max(.0000001, Math.abs(n(entity?.textHeight, 2.5)));
  const ew0 = Math.max(0, Math.abs(n(entity?.extentsWidth, 0)));
  const eh0 = Math.max(0, Math.abs(n(entity?.extentsHeight, 0)));
  const rw0 = Math.max(0, Math.abs(n(entity?.rectWidth, 0)));
  const rh0 = Math.max(0, Math.abs(n(entity?.rectHeight, 0)));
  const spacing = Math.max(.25, Math.min(4, n(entity?.lineSpacing, 1) || 1));
  const lines = String(decodedText ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  while (lines.length > 1 && !String(lines.at(-1) ?? '').trim()) lines.pop();
  const lineCount = Math.max(1, lines.length);
  const expectedHeight = h0 * (1 + Math.max(0, lineCount - 1) * (5 / 3) * spacing);
  const scoreHeight = value => value > 0 ? Math.abs(Math.log(Math.max(1e-12, value / Math.max(1e-12, expectedHeight)))) : Infinity;

  let actualHeight0 = eh0, actualWidth0 = ew0, mode = 'declared';
  if (ew0 > 0 && eh0 > 0) {
    const scoreEwAsHeight = scoreHeight(ew0);
    const scoreEhAsHeight = scoreHeight(eh0);
    // A small hysteresis avoids swapping truly square/tiny MTEXT only because of
    // insignificant floating point differences. The AC1032 field diagnostic selects
    // extentsWidth as the vertical extent for virtually all normal MTEXT in the sample.
    if (scoreEwAsHeight + 0.03 < scoreEhAsHeight) {
      actualHeight0 = ew0; actualWidth0 = eh0; mode = 'web-extents-swapped';
    } else if (scoreEhAsHeight + 0.03 < scoreEwAsHeight) {
      actualHeight0 = eh0; actualWidth0 = ew0; mode = 'declared';
    } else if (rw0 > 0) {
      const ewWidthScore = Math.abs(Math.log(Math.max(1e-12, ew0 / rw0)));
      const ehWidthScore = Math.abs(Math.log(Math.max(1e-12, eh0 / rw0)));
      if (ehWidthScore + 0.03 < ewWidthScore) {
        actualHeight0 = ew0; actualWidth0 = eh0; mode = 'web-extents-swapped-width-evidence';
      }
    }
  } else if (ew0 > 0 && !eh0) {
    actualHeight0 = ew0; actualWidth0 = rw0; mode = 'web-height-from-extents-width';
  }

  const referenceWidth0 = rw0 > 0 ? rw0 : actualWidth0;
  const referenceHeight0 = rh0 > 0 ? rh0 : actualHeight0;
  return {
    actualWidth: actualWidth0 * scale,
    actualHeight: actualHeight0 * scale,
    referenceWidth: referenceWidth0 * scale,
    referenceHeight: referenceHeight0 * scale,
    mode
  };
}

function makeTransform(parent = null, insertion = { x: 0, y: 0 }, sx = 1, sy = 1, rotation = 0, base = { x: 0, y: 0 }) {
  const c = Math.cos(rotation), s = Math.sin(rotation);
  return {
    rotation: (parent?.rotation || 0) + rotation,
    scaleX: (parent?.scaleX || 1) * sx,
    scaleY: (parent?.scaleY || 1) * sy,
    point(input) {
      const q = p2(input), x = (q.x - n(base.x)) * sx, y = (q.y - n(base.y)) * sy;
      const local = { x: n(insertion.x) + x * c - y * s, y: n(insertion.y) + x * s + y * c };
      return parent ? parent.point(local) : local;
    }
  };
}
const IDENTITY = makeTransform();

function commonProps(entity, inherited = null, ctx = null) {
  let layer = String(entity?.layer || inherited?.layer || '0');
  if (layer === '0' && inherited?.layer) layer = inherited.layer;
  const sourceHandle = handleKey(entity?.handle);
  const rawEntityColor = ctx?.rawEntityColors?.get?.(sourceHandle) || null;
  let spec = normalizeCadColor(entity?.colorIndex, entity?.color, 'entity', rawEntityColor || ((entity?.color && typeof entity.color === 'object') ? entity.color : null), entity?.colorMethod);
  if (spec.colorMethod === 'ByBlock' && inherited) {
    spec = {
      ...spec,
      colorIndex: inherited.colorIndex ?? 256,
      trueColorArgb: inherited.trueColorArgb ?? null,
      colorMethod: inherited.colorMethod || ((inherited.trueColorArgb ?? null) !== null ? 'TrueColor' : 'ByLayer'),
      sourceColorReason: 'inherited-byblock:' + (inherited.sourceColorReason || inherited.colorMethod || 'parent')
    };
  }
  if (ctx?.colorStats) ctx.colorStats[spec.sourceColorReason] = (ctx.colorStats[spec.sourceColorReason] || 0) + 1;
  return {
    layer,
    colorIndex: spec.colorIndex,
    trueColorArgb: spec.trueColorArgb,
    colorMethod: spec.colorMethod,
    sourceColorReason: spec.sourceColorReason,
    sourceColorRaw: spec.sourceColorRaw,
    sourceHandle,
    rawDwgEntityColorIndex: rawEntityColor?.index ?? null,
    rawDwgEntityColorMethod: rawEntityColor?.method ?? null,
    rawDwgEntityColorRgb: rawEntityColor?.rgb ?? null,
    sourceType: upper(entity?.type),
    lineType: entity?.lineType || null,
    lineweight: entity?.lineweight ?? null,
    lineTypeScale: Math.max(.01, n(entity?.lineTypeScale ?? entity?.linetypeScale ?? entity?.ltscale, 1))
  };
}

function appendUnsupported(ctx, type, amount = 1) {
  const key = upper(type) || 'UNKNOWN';
  ctx.unsupported[key] = (ctx.unsupported[key] || 0) + amount;
}

function expandBulges(vertices, closed, transform) {
  const src = (vertices || []).map(v => ({ ...p2(v), bulge: n(v?.bulge) }));
  if (src.length < 2) return src.map(transform.point);
  const out = [];
  const count = closed ? src.length : src.length - 1;
  for (let i = 0; i < count; i++) {
    const a = src[i], b = src[(i + 1) % src.length];
    if (!out.length) out.push(transform.point(a));
    const bulge = n(a.bulge);
    if (Math.abs(bulge) < 1e-10) {
      out.push(transform.point(b));
      continue;
    }
    const dx = b.x - a.x, dy = b.y - a.y, chord = Math.hypot(dx, dy);
    if (chord < 1e-12) continue;
    const theta = 4 * Math.atan(bulge);
    const radius = chord * (1 + bulge * bulge) / (4 * Math.abs(bulge));
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const h = chord * (1 - bulge * bulge) / (4 * bulge);
    const ux = -dy / chord, uy = dx / chord;
    const center = { x: mid.x + ux * h, y: mid.y + uy * h };
    const start = Math.atan2(a.y - center.y, a.x - center.x);
    const steps = Math.max(4, Math.min(96, Math.ceil(Math.abs(theta) / (Math.PI / 18))));
    for (let j = 1; j <= steps; j++) {
      const ang = start + theta * j / steps;
      out.push(transform.point({ x: center.x + radius * Math.cos(ang), y: center.y + radius * Math.sin(ang) }));
    }
  }
  if (closed && out.length > 1) {
    const a = out[0], b = out[out.length - 1];
    if (Math.hypot(a.x - b.x, a.y - b.y) < 1e-8) out.pop();
  }
  return out;
}

function ellipsePoints(entity, transform, steps = 96) {
  const center = p2(entity.center), major = p2(entity.majorAxisEndPoint);
  const ratio = Math.abs(n(entity.axisRatio, 1));
  const minor = { x: -major.y * ratio, y: major.x * ratio };
  let start = n(entity.startAngle, 0), end = n(entity.endAngle, Math.PI * 2);
  let sweep = end - start;
  while (sweep <= 0) sweep += Math.PI * 2;
  const count = Math.max(12, Math.min(256, Math.ceil(steps * sweep / (Math.PI * 2))));
  const pts = [];
  for (let i = 0; i <= count; i++) {
    const t = start + sweep * i / count;
    pts.push(transform.point({ x: center.x + major.x * Math.cos(t) + minor.x * Math.sin(t), y: center.y + major.y * Math.cos(t) + minor.y * Math.sin(t) }));
  }
  const closed = Math.abs(sweep - Math.PI * 2) < 1e-4;
  if (closed) pts.pop();
  return { points: pts, closed };
}

function circlePoints(center, radius, transform, start = 0, end = Math.PI * 2) {
  let sweep = end - start;
  while (sweep <= 0) sweep += Math.PI * 2;
  const count = Math.max(12, Math.min(192, Math.ceil(96 * sweep / (Math.PI * 2))));
  const pts = [];
  for (let i = 0; i <= count; i++) {
    const t = start + sweep * i / count;
    pts.push(transform.point({ x: center.x + radius * Math.cos(t), y: center.y + radius * Math.sin(t) }));
  }
  const closed = Math.abs(sweep - Math.PI * 2) < 1e-4;
  if (closed) pts.pop();
  return { points: pts, closed };
}

const TCVN3_SOURCE = 'µ¸¶·¹¨»¾¼½Æ©ÇÊÈÉË®ÌÐÎÏÑªÒÕÓÔÖ×ÝØÜÞßãáâä«åèæçé¬êíëìîïóñòô­õøö÷ùúýûüþ¡¢§£¤¥¦';
const TCVN3_UNICODE = 'àáảãạăằắẳẵặâầấẩẫậđèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵĂÂĐÊÔƠƯ';
const TCVN3_MAP = new Map([...TCVN3_SOURCE].map((ch, i) => [ch, [...TCVN3_UNICODE][i]]));

function decodeCadUnicodeEscapes(value, stats = null) {
  return String(value ?? '').replace(/\\U\+([0-9A-Fa-f]{4})/g, (_, hex) => {
    if (stats) stats.unicodeEscapesDecoded++;
    return String.fromCodePoint(parseInt(hex, 16));
  });
}
function mtextParagraphAlignmentV02254(raw) {
  const m = String(raw ?? '').match(/\\p[^;{}]*?q([clrdj])[^;{}]*;/i);
  if (!m) return 'Left';
  const q = String(m[1]).toLowerCase();
  return q === 'c' ? 'Center' : q === 'r' ? 'Right' : (q === 'j' || q === 'd') ? 'Justify' : 'Left';
}
function cleanCadText(value, isMText = false, stats = null) {
  let text = decodeCadUnicodeEscapes(value, stats)
    .replace(/%%d/gi, '°').replace(/%%p/gi, '±').replace(/%%c/gi, 'Ø')
    .replace(/\\~/g, ' ');
  if (isMText) {
    // AutoCAD MTEXT: \p...; (p thuong) la paragraph properties, con \P
    // (P hoa) moi la xuong dong. Khong dung /i cho \P, neu khong se ro ri
    // "\pi1.29249E+005;" thanh "i1.29249E+005;" tren man hinh.
    text = text.replace(/\\p[^;{}]*;/g, () => { if (stats) stats.paragraphFormatsRemoved++; return ''; })
      .replace(/\\P/g, '\n')
      .replace(/\\S([^;]*);/gi, (_, body) => String(body).replace(/[#^]/g, '/'))
      .replace(/\\[ACFHQTW][^;]*;/gi, '')
      .replace(/\\[LlOoKk]/g, '')
      .replace(/\\\\/g, '\\')
      .replace(/[{}]/g, '');
  }
  return text.replace(/\r/g, '').normalize('NFC');
}
function decodeTcvn3(value, uppercaseFont = false) {
  const source = String(value ?? '');
  let changed = false, output = '';
  for (const ch of source) {
    const mapped = TCVN3_MAP.get(ch);
    if (mapped !== undefined) { changed = true; output += mapped; }
    else output += ch;
  }
  // Font VH thường là bộ chữ hoa, nhưng nhiều hồ sơ dùng cùng font cho câu thường.
  // Chỉ ép hoa khi chính chuỗi nguồn có dạng tiêu đề, tránh biến "Ghi chó" thành "GHI CHÚ".
  if (changed && uppercaseFont) {
    const letters = [...source].filter(ch => /[A-Za-z]/.test(ch));
    const upper = letters.filter(ch => /[A-Z]/.test(ch)).length;
    const lower = letters.filter(ch => /[a-z]/.test(ch)).length;
    if (letters.length >= 3 && upper >= 3 && upper >= Math.max(1, lower * 2)) output = output.toLocaleUpperCase('vi-VN');
  }
  return { text: output.normalize('NFC'), changed };
}
function styleFontFile(entry) {
  return String(entry?.fontFile ?? entry?.font_file ?? entry?.font ?? entry?.fontName ?? entry?.fileName ?? '').trim();
}
function styleBigFontFile(entry) {
  return String(entry?.bigFontFile ?? entry?.bigfont_file ?? entry?.bigFont ?? entry?.bigfont ?? '').trim();
}
function detectTextEncoding(styleName, fontFile) {
  const key = upper(`${styleName} ${fontFile}`);
  if (/VNI[-_. ]/.test(key)) return 'VNI';
  if (/(^|[ ._\/-])\.?VN[A-Z0-9]|VNTIME|VNARIAL|VH[A-Z0-9]+|VNSWISS/.test(key)) return 'TCVN3';
  return 'Unicode';
}
function isLegacyUppercaseFont(styleName, fontFile) {
  const key = upper(`${styleName} ${fontFile}`).replace(/\.[A-Z0-9]+$/, '');
  return /\.VN[A-Z0-9]*H(?:\s|$)|VHTIME|VHARIAL|VHMEMO|VH[A-Z]+/.test(key);
}
function cssFontFamily(styleName, fontFile) {
  const key = upper(`${styleName} ${fontFile}`);
  if (/COURIER|MONO|TXT\.SHX/.test(key)) return '"Courier New", monospace';
  if (/TIME|ROMAN|MEMO|SERIF/.test(key)) return '"Times New Roman", "Liberation Serif", serif';
  if (/SYMBOL|WING|GREEK/.test(key)) return '"Segoe UI Symbol", Arial, sans-serif';
  return 'Arial, "Segoe UI", sans-serif';
}
function buildTextStyleMaps(database, rawTables) {
  const byName = new Map(), byHandle = new Map();
  const entries = database?.tables?.STYLE?.entries || database?.tables?.TEXTSTYLE?.entries || [];
  const add = source => {
    if (!source) return;
    const name = String(source.name ?? source.styleName ?? '').trim() || 'STANDARD';
    const raw = rawTables?.styles?.get(upper(name));
    const fontFile = styleFontFile(source) || raw?.fontFile || '';
    const bigFontFile = styleBigFontFile(source) || raw?.bigFontFile || '';
    const encoding = detectTextEncoding(name, fontFile);
    const item = {
      name, fontFile, bigFontFile, encoding,
      uppercaseLegacy: encoding === 'TCVN3' && isLegacyUppercaseFont(name, fontFile),
      fontCss: cssFontFamily(name, fontFile),
      widthFactor: Math.max(.05, Math.min(20, n(source.widthFactor ?? source.width_factor ?? raw?.widthFactor, 1))),
      obliqueDeg: (()=>{const v=n(source.obliqueAngle ?? source.oblique_angle ?? raw?.obliqueAngle,0);return Math.abs(v)<=Math.PI*2+1e-6?v*DEG:v})(),
      handle: handleKey(source.handle || raw?.handle)
    };
    byName.set(upper(name), item);
    if (item.handle) byHandle.set(item.handle, item);
  };
  entries.forEach(add);
  for (const raw of rawTables?.styles?.values?.() || []) if (!byName.has(upper(raw.name))) add(raw);
  if (!byName.has('STANDARD')) add({ name: 'STANDARD', fontFile: 'Arial.ttf' });
  return { byName, byHandle, entries: [...byName.values()] };
}
function entityStyleName(entity) {
  const candidate = entity?.styleName ?? entity?.textStyleName ?? entity?.textStyle?.name ?? entity?.style?.name ??
    (typeof entity?.style === 'string' ? entity.style : '') ?? '';
  return String(candidate || '').trim();
}
function resolveTextStyle(entity, ctx) {
  const name = entityStyleName(entity);
  let style = name ? ctx.textStyles.byName.get(upper(name)) : null;
  if (!style) {
    const key = handleKey(entity?.styleHandle ?? entity?.textStyleHandle ?? entity?.style?.handle ?? entity?.style);
    if (key) style = ctx.textStyles.byHandle.get(key);
  }
  if (!style && name) {
    const encoding = detectTextEncoding(name, name);
    style = { name, fontFile: name, bigFontFile: '', encoding, uppercaseLegacy: encoding === 'TCVN3' && isLegacyUppercaseFont(name, name), fontCss: cssFontFamily(name, name), widthFactor: 1, obliqueDeg: 0, handle: '' };
  }
  return style || ctx.textStyles.byName.get('STANDARD');
}
function decodedTextRecord(entity, ctx, isMText = false, rawValue = '') {
  const style = resolveTextStyle(entity, ctx);
  const beforeEscapes = ctx.textStats.unicodeEscapesDecoded;
  const beforeParagraphFormats = ctx.textStats.paragraphFormatsRemoved;
  let text = cleanCadText(rawValue, isMText, ctx.textStats);
  let converted = false, detectedEncoding = style.encoding || 'Unicode';
  const vn = globalThis.DwgVietnameseNormalizerV02253;
  if (vn) {
    const result = vn.toUnicode(text, { mode: 'AUTO', styleName: style.name, fontFile: style.fontFile, threshold: .80 });
    text = result.value; converted = result.changed; detectedEncoding = result.encoding || detectedEncoding;
    if (converted) {
      if (detectedEncoding === 'TCVN3') ctx.textStats.tcvn3Converted++;
      else if (detectedEncoding === 'VNI') ctx.textStats.vniConverted++;
      else if (detectedEncoding === 'VIQR') ctx.textStats.viqrConverted++;
    }
  } else if (style.encoding === 'TCVN3') {
    const result = decodeTcvn3(text, style.uppercaseLegacy);
    text = result.text; converted = result.changed;
    if (converted) ctx.textStats.tcvn3Converted++;
  }
  if (beforeEscapes !== ctx.textStats.unicodeEscapesDecoded) ctx.textStats.entitiesWithUnicodeEscapes++;
  if (beforeParagraphFormats !== ctx.textStats.paragraphFormatsRemoved) ctx.textStats.entitiesWithParagraphFormatting++;
  ctx.textStats.total++;
  ctx.textStats.styles[style.name] = (ctx.textStats.styles[style.name] || 0) + 1;
  return {
    text,
    fontName: converted && vn ? vn.recommendFont(style.name, style.fontFile, style.fontCss) : style.fontCss,
    fontCss: converted && vn ? vn.recommendFont(style.name, style.fontFile, style.fontCss) : style.fontCss,
    sourceStyleName: style.name,
    sourceFontFile: style.fontFile,
    sourceBigFontFile: style.bigFontFile,
    sourceTextEncoding: detectedEncoding,
    sourceTextConverted: converted,
    textWidthFactor: style.widthFactor || 1,
    textObliqueDeg: style.obliqueDeg || 0
  };
}


function appendUniquePoint(points, point, epsilon = 1e-8) {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
  const last = points[points.length - 1];
  if (!last || Math.hypot(last.x - point.x, last.y - point.y) > epsilon) points.push(point);
}

function sampleHatchArc(center, radius, start, end, isCCW, transform) {
  radius = Math.abs(n(radius));
  if (radius <= 1e-12) return [];
  let sweep = n(end) - n(start);
  if (isCCW) while (sweep <= 0) sweep += Math.PI * 2;
  else while (sweep >= 0) sweep -= Math.PI * 2;
  const count = Math.max(8, Math.min(192, Math.ceil(Math.abs(sweep) / (Math.PI / 24))));
  const pts = [];
  for (let i = 0; i <= count; i++) {
    const a = n(start) + sweep * i / count;
    pts.push(transform.point({ x: n(center?.x) + radius * Math.cos(a), y: n(center?.y) + radius * Math.sin(a) }));
  }
  return pts;
}

function sampleHatchEllipse(edge, transform) {
  const center = p2(edge?.center), major = p2(edge?.end);
  const ratio = Math.abs(n(edge?.lengthOfMinorAxis, 1));
  const majorLength = Math.hypot(major.x, major.y);
  if (majorLength <= 1e-12 || ratio <= 1e-12) return [];
  const minor = { x: -major.y * ratio, y: major.x * ratio };
  let sweep = n(edge?.endAngle) - n(edge?.startAngle);
  if (edge?.isCCW) while (sweep <= 0) sweep += Math.PI * 2;
  else while (sweep >= 0) sweep -= Math.PI * 2;
  const count = Math.max(8, Math.min(192, Math.ceil(Math.abs(sweep) / (Math.PI / 24))));
  const pts = [];
  for (let i = 0; i <= count; i++) {
    const a = n(edge?.startAngle) + sweep * i / count;
    pts.push(transform.point({
      x: center.x + major.x * Math.cos(a) + minor.x * Math.sin(a),
      y: center.y + major.y * Math.cos(a) + minor.y * Math.sin(a)
    }));
  }
  return pts;
}

function hatchBoundaryPoints(path, transform) {
  if (!path) return [];
  if (Array.isArray(path.vertices) && path.vertices.length >= 2)
    return expandBulges(path.vertices, path.isClosed !== 0, transform);

  const points = [];
  for (const edge of path.edges || []) {
    let sampled = [];
    switch (int(edge?.type)) {
      case 1:
        sampled = [transform.point(edge.start), transform.point(edge.end)];
        break;
      case 2:
        sampled = sampleHatchArc(p2(edge.center), edge.radius, edge.startAngle, edge.endAngle, edge.isCCW !== 0, transform);
        break;
      case 3:
        sampled = sampleHatchEllipse(edge, transform);
        break;
      case 4: {
        const src = edge.fitPoints?.length ? edge.fitPoints : edge.controlPoints;
        sampled = (src || []).map(transform.point);
        break;
      }
    }
    for (const q of sampled) appendUniquePoint(points, q);
  }
  if (points.length > 2) {
    const a = points[0], b = points[points.length - 1];
    if (Math.hypot(a.x - b.x, a.y - b.y) <= 1e-8) points.pop();
  }
  return points;
}

function polygonSignedArea(points) {
  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    area += a.x * b.y - b.x * a.y;
  }
  return area / 2;
}

function convertHatch(entity, base, transform, ctx) {
  const paths = entity?.boundaryPaths || [];
  const solid = int(entity?.solidFill) !== 0 || upper(entity?.patternName) === 'SOLID';
  const line = entity?.definitionLines?.[0];
  const offset = p2(line?.offset);
  const spacing = Math.max(1e-6, Math.hypot(offset.x, offset.y) || Math.abs(n(entity?.patternScale, 1)));
  const angle = n(line?.angle, n(entity?.patternAngle)) * DEG;

  // Desktop LibreDwgJsonParser keeps the largest usable boundary for one HATCH.
  // Do the same in PWA so holes/secondary paths are not emitted as independent
  // filled entities and the two viewers receive the same entity count/shape.
  let best = null;
  for (let i = 0; i < paths.length; i++) {
    const points = hatchBoundaryPoints(paths[i], transform);
    if (points.length < 2) continue;
    const score = points.length >= 3 ? Math.abs(polygonSignedArea(points)) : 0;
    if (!best || score > best.score) best = { points, path: paths[i], index: i, score };
  }
  if (!best) { appendUnsupported(ctx, 'HATCH_EMPTY'); return []; }

  const points = best.points;
  const closed = best.path?.isClosed !== 0 || points.length >= 3;
  if (points.length < 3)
    return [{ type: 'LWPOLYLINE', points, closed, approximationOf: 'HATCH_BOUNDARY', ...base }];

  return [{
    type: 'FILL', points, closed: true,
    fillMode: solid ? 'solid' : 'hatch',
    // Desktop uses 255 for SOLID and 128 for patterned HATCH. Keep the same
    // visual weight instead of the old 0.9 alpha which dominated the PWA view.
    opacity: solid ? 1 : (128 / 255),
    hatchSpacing: spacing * Math.max(1e-12, (Math.abs(transform.scaleX) + Math.abs(transform.scaleY)) / 2),
    hatchAngle: angle + transform.rotation * DEG,
    hatchPattern: 'lines',
    sourceHatchPattern: String(entity?.patternName || ''),
    sourceHatchPathIndex: best.index,
    approximationOf: 'HATCH',
    ...base
  }];
}

function convertEntity(entity, ctx, transform = IDENTITY, inherited = null, depth = 0) {
  if (!entity || depth > 12) return [];
  const type = upper(entity.type), base = commonProps(entity, inherited, ctx);
  const out = [];
  const transformedScale = Math.max(1e-12, (Math.abs(transform.scaleX) + Math.abs(transform.scaleY)) / 2);
  switch (type) {
    case 'LINE':
      out.push({ type: 'LINE', a: transform.point(entity.startPoint), b: transform.point(entity.endPoint), ...base });
      break;
    case 'CIRCLE': {
      const center = p2(entity.center), radius = Math.abs(n(entity.radius));
      if (Math.abs(Math.abs(transform.scaleX) - Math.abs(transform.scaleY)) < 1e-9) {
        out.push({ type: 'CIRCLE', center: transform.point(center), radius: radius * Math.abs(transform.scaleX), ...base });
      } else {
        const q = circlePoints(center, radius, transform);
        out.push({ type: 'LWPOLYLINE', points: q.points, closed: q.closed, ...base, approximationOf: 'CIRCLE' });
      }
      break;
    }
    case 'ARC': {
      const center = p2(entity.center), radius = Math.abs(n(entity.radius));
      const start = n(entity.startAngle), end = n(entity.endAngle);
      if (Math.abs(Math.abs(transform.scaleX) - Math.abs(transform.scaleY)) < 1e-9) {
        out.push({ type: 'ARC', center: transform.point(center), radius: radius * Math.abs(transform.scaleX), startDeg: start * DEG + transform.rotation * DEG, endDeg: end * DEG + transform.rotation * DEG, ...base });
      } else {
        const q = circlePoints(center, radius, transform, start, end);
        out.push({ type: 'LWPOLYLINE', points: q.points, closed: false, ...base, approximationOf: 'ARC' });
      }
      break;
    }
    case 'ELLIPSE': {
      const q = ellipsePoints(entity, transform);
      out.push({ type: 'LWPOLYLINE', points: q.points, closed: q.closed, ...base, approximationOf: 'ELLIPSE' });
      break;
    }
    case 'LWPOLYLINE': {
      const flag = int(entity.flag);
      const closed = isClosedLwPolyline(entity);
      ctx.lwPolylineStats.total++;
      if (closed) ctx.lwPolylineStats.closed++;
      if ((flag & 512) !== 0) ctx.lwPolylineStats.closedFlag512++;
      if ((flag & 1) !== 0) ctx.lwPolylineStats.closedLegacyFlag1++;
      if (entity?.closed === true || entity?.isClosed === true) ctx.lwPolylineStats.closedExplicit++;
      const points = expandBulges(entity.vertices, closed, transform);
      if (points.length >= 2) out.push({ type: 'LWPOLYLINE', points, closed, sourceFlag: flag, ...base });
      else appendUnsupported(ctx, type + '_EMPTY');
      break;
    }
    case 'POLYLINE2D':
    case 'POLYLINE3D': {
      const closed = (n(entity.flag) & 1) !== 0;
      const vertices = entity.vertices || [];
      const points = type === 'POLYLINE2D' ? expandBulges(vertices, closed, transform) : vertices.map(transform.point);
      if (points.length >= 2) out.push({ type: 'POLYLINE', points, closed, ...base });
      else appendUnsupported(ctx, type + '_EMPTY');
      break;
    }
    case 'SPLINE': {
      const source = entity.fitPoints?.length ? entity.fitPoints : entity.controlPoints;
      const points = (source || []).map(transform.point);
      if (points.length >= 2) out.push({ type: 'LWPOLYLINE', points, closed: (n(entity.flag) & 1) !== 0, ...base, approximationOf: 'SPLINE' });
      else appendUnsupported(ctx, 'SPLINE_EMPTY');
      break;
    }
    case 'HATCH':
      out.push(...convertHatch(entity, base, transform, ctx));
      break;
    case 'TEXT':
    case 'ATTRIB':
    case 'ATTDEF': {
      const textInfo = decodedTextRecord(entity, ctx, false, entity.text ?? entity.value ?? entity.defaultValue);
      if (textInfo.text) {
        const alignmentPoint = entity.endPoint ? transform.point(entity.endPoint) : null;
        out.push({
          type: 'TEXT',
          position: transform.point(entity.startPoint ?? entity.insertionPoint),
          alignmentPoint,
          textHAlign: Math.trunc(n(entity.halign)),
          textVAlign: Math.trunc(n(entity.valign)),
          height: Math.max(.0001, Math.abs(n(entity.textHeight, 2.5)) * transformedScale),
          rotationDeg: n(entity.rotation) * DEG + transform.rotation * DEG,
          ...textInfo,
          textWidthFactor: Math.max(.05, Math.abs(n(entity.xScale, textInfo.textWidthFactor || 1))),
          textObliqueDeg: Number.isFinite(Number(entity.obliqueAngle)) ? n(entity.obliqueAngle) * DEG : textInfo.textObliqueDeg,
          ...base
        });
      }
      break;
    }
    case 'MTEXT': {
      const rawMText = String(entity.text ?? '');
      const textInfo = decodedTextRecord(entity, ctx, true, rawMText);
      const mtextParagraphAlignment = mtextParagraphAlignmentV02254(rawMText);
      const webExtents = resolveWebMTextExtentsV02219(entity, textInfo.text, transformedScale);
      if (ctx?.mtextExtentsStats) ctx.mtextExtentsStats[webExtents.mode] = (ctx.mtextExtentsStats[webExtents.mode] || 0) + 1;
      if (textInfo.text) out.push({
        type: 'MTEXT',
        position: transform.point(entity.insertionPoint),
        textAttachmentPoint: Math.max(1, Math.min(9, Math.trunc(n(entity.attachmentPoint, 1)) || 1)),
        textReferenceWidth: webExtents.referenceWidth,
        textReferenceHeight: webExtents.referenceHeight,
        mtextActualWidth: webExtents.actualWidth,
        mtextActualHeight: webExtents.actualHeight,
        mtextReferenceWidth: webExtents.referenceWidth,
        mtextWebExtentsMode: webExtents.mode,
        mtextParagraphAlignment,
        mtextLineSpacingStyle: Math.max(1, Math.min(2, Math.trunc(n(entity.lineSpacingStyle, 1)) || 1)),
        mtextLineSpacingFactor: Math.max(.25, Math.min(4, n(entity.lineSpacing, 1) || 1)),
        height: Math.max(.0001, Math.abs(n(entity.textHeight, 2.5)) * transformedScale),
        rotationDeg: (entity.direction && (Math.abs(n(entity.direction.x)-1)>1e-9 || Math.abs(n(entity.direction.y))>1e-9)
          ? Math.atan2(n(entity.direction.y), n(entity.direction.x)) * DEG
          : n(entity.rotation) * DEG) + transform.rotation * DEG,
        ...textInfo, ...base
      });
      break;
    }
    case 'DIMENSION': {
      const a0 = entity.subDefinitionPoint1 || entity.centerPoint || entity.definitionPoint;
      const b0 = entity.subDefinitionPoint2 || entity.definitionPoint;
      if (a0 && b0) {
        const a = transform.point(a0), b = transform.point(b0), tp = transform.point(entity.textPoint || entity.definitionPoint || b0);
        const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy);
        const offset = len > 1e-12 ? (tp.x - a.x) * (-dy / len) + (tp.y - a.y) * (dx / len) : 0;
        const textInfo = decodedTextRecord(entity, ctx, true, entity.text === '<>' ? '' : (entity.text || ''));
        out.push({ type: 'DIMENSION', a, b, offset, text: textInfo.text, textOverride: textInfo.text, height: Math.max(.0001, 2.5 * transformedScale), textHeight: Math.max(.0001, 2.5 * transformedScale), arrowSize: Math.max(.0001, 2 * transformedScale), ...textInfo, ...base });
      } else appendUnsupported(ctx, 'DIMENSION_' + (entity.subclassMarker || 'UNKNOWN'));
      break;
    }
    case 'INSERT': {
      const block = ctx.blocks.get(upper(entity.name));
      if (!block || !Array.isArray(block.entities)) {
        appendUnsupported(ctx, 'INSERT_BLOCK_MISSING');
        break;
      }
      if (ctx.blockStack.includes(upper(entity.name))) {
        appendUnsupported(ctx, 'INSERT_RECURSIVE');
        break;
      }
      const rows = Math.max(1, Math.min(100, Math.trunc(n(entity.rowCount, 1))));
      const cols = Math.max(1, Math.min(100, Math.trunc(n(entity.columnCount, 1))));
      const instances = rows * cols;
      if (instances > 1000) {
        appendUnsupported(ctx, 'INSERT_ARRAY_TRUNCATED', instances - 1000);
      }
      let made = 0;
      ctx.blockStack.push(upper(entity.name));
      for (let row = 0; row < rows && made < 1000; row++) {
        for (let col = 0; col < cols && made < 1000; col++, made++) {
          const insertion = p2(entity.insertionPoint);
          insertion.x += col * n(entity.columnSpacing);
          insertion.y += row * n(entity.rowSpacing);
          const childTransform = makeTransform(transform, insertion, n(entity.xScale, 1), n(entity.yScale, 1), n(entity.rotation), p2(block.basePoint));
          const inheritedStyle = { ...base, layer: base.layer };
          for (const child of block.entities) out.push(...convertEntity(child, ctx, childTransform, inheritedStyle, depth + 1));
        }
      }
      ctx.blockStack.pop();
      for (const attr of entity.attribs || []) out.push(...convertEntity(attr, ctx, transform, base, depth + 1));
      break;
    }
    case 'POINT': {
      const q = transform.point(entity.position);
      const size = Math.max(0.05, transformedScale * .5);
      out.push({ type: 'LINE', a: { x: q.x - size, y: q.y }, b: { x: q.x + size, y: q.y }, ...base, approximationOf: 'POINT' });
      out.push({ type: 'LINE', a: { x: q.x, y: q.y - size }, b: { x: q.x, y: q.y + size }, ...base, approximationOf: 'POINT' });
      break;
    }
    default:
      appendUnsupported(ctx, type);
  }
  return out.filter(e => {
    const points = [];
    if (e.a) points.push(e.a);
    if (e.b) points.push(e.b);
    if (e.center) points.push(e.center);
    if (e.position) points.push(e.position);
    if (e.points) points.push(...e.points);
    return points.every(q => Number.isFinite(q.x) && Number.isFinite(q.y));
  });
}

function convertDatabase(database, fileName, meta = {}, rawTables = null) {
  const layerEntries = database?.tables?.LAYER?.entries || [];
  const blockEntries = database?.tables?.BLOCK_RECORD?.entries || [];
  const blocks = new Map(blockEntries.map(b => [upper(b.name), b]));
  const textStyles = buildTextStyleMaps(database, rawTables);
  const colorStats = {};
  const layerStyles = layerEntries.map(layer => {
    const name = String(layer.name || '0');
    const raw = rawTables?.layers?.get(upper(name)) || null;
    const spec = normalizeCadColor(layer.colorIndex, layer.color, 'layer', raw || ((layer.color && typeof layer.color === 'object') ? layer.color : null), layer.colorMethod);
    colorStats['layer:' + spec.sourceColorReason] = (colorStats['layer:' + spec.sourceColorReason] || 0) + 1;
    return {
      name,
      colorIndex: spec.colorIndex,
      trueColorArgb: spec.trueColorArgb,
      colorMethod: spec.colorMethod,
      sourceColorReason: spec.sourceColorReason,
      sourceColorRaw: spec.sourceColorRaw,
      rawDwgColorIndex: raw?.index ?? null,
      rawDwgColorMethod: raw?.method ?? null,
      rawDwgColorRgb: raw?.rgb ?? null,
      isOff: !!layer.off || spec.isOff || n(layer.colorIndex) < 0,
      frozen: !!layer.frozen,
      locked: !!layer.locked,
      lineType: layer.lineType || null,
      lineweight: layer.lineweight ?? null
    };
  });
  const ctx = {
    blocks, unsupported: {}, blockStack: [], textStyles, colorStats, rawEntityColors: rawTables?.entityColors || new Map(),
    textStats: { total: 0, tcvn3Converted: 0, vniConverted: 0, viqrConverted: 0, unicodeEscapesDecoded: 0, entitiesWithUnicodeEscapes: 0, paragraphFormatsRemoved: 0, entitiesWithParagraphFormatting: 0, styles: {} },
    mtextExtentsStats: {},
    lwPolylineStats: { total: 0, closed: 0, closedFlag512: 0, closedLegacyFlag1: 0, closedExplicit: 0 }
  };
  const entities = [];
  const sourceEntities = Array.isArray(database?.entities) ? database.entities : [];
  for (let i = 0; i < sourceEntities.length; i++) {
    if (i % 500 === 0) postProgress('convert', `Đang chuyển đối tượng ${i.toLocaleString('vi-VN')} / ${sourceEntities.length.toLocaleString('vi-VN')}…`, 50 + Math.round(45 * i / Math.max(1, sourceEntities.length)));
    entities.push(...convertEntity(sourceEntities[i], ctx));
  }
  const layers = [...new Set(entities.map(e => String(e.layer || '0')))];
  if (!layers.length) layers.push('0');
  const styleMap = new Map(layerStyles.map(s => [upper(s.name), s]));
  for (const name of layers) {
    if (!styleMap.has(upper(name))) {
      const raw = rawTables?.layers?.get(upper(name));
      const spec = normalizeCadColor(raw?.index, raw?.rgb, 'layer', raw, raw?.method);
      const item = { name, colorIndex: spec.colorIndex, trueColorArgb: spec.trueColorArgb, colorMethod: spec.colorMethod, sourceColorReason: spec.sourceColorReason, isOff: false, frozen: false, locked: false };
      layerStyles.push(item); styleMap.set(upper(name), item);
    }
  }
  const visibleLayers = layers.filter(name => !styleMap.get(upper(name))?.isOff && !styleMap.get(upper(name))?.frozen);
  return {
    projectType: 'DwgSketchProject',
    version: 5,
    drawingUnit: detectDrawingUnitWorker(database, meta),
    savedAt: new Date().toISOString(),
    sourceFormat: 'DWG Direct WebAssembly',
    sourceFile: fileName,
    intermediateFile: null,
    unsupportedTypes: ctx.unsupported,
    layerStyles,
    textStyles: textStyles.entries,
    entities,
    overlays: [],
    visibleLayers: visibleLayers.length ? visibleLayers : layers,
    drawingBounds: null,
    exportRegion: null,
    display: {
      hideSmallText: false, minimumTextPixel: 1, dwgTextScale: 1, useDwgColors: true,
      exportBackground: 'Dark', enableSnap: true, snapEndpoint: true, snapMidpoint: true,
      snapCenter: true, snapQuadrant: true, snapIntersection: true, snapPerpendicular: true,
      snapNearest: true, snapCombinedVersion: 1, snapTolerancePixel: 14,
      exportScope: 'full', printFrameBorder: false, exportBgMode: 'white', exportBgColor: '#ffffff',
      exportStrokeMode: 'original', exportStrokeColor: '#000000', autoPromoteDwgObjects: true, autoPromoteThreshold: 5000
    },
    dwgImport: {
      engine: '@mlightcad/libredwg-web 0.7.9 local + PWA DWG parity adapter 0.22.19 FIX1',
      workerVersion: DWG_WORKER_VERSION,
      engineVersion: DWG_ENGINE_VERSION,
      engineSource: DWG_ENGINE_SOURCE,
      version: typeof meta.version === 'object' ? String(meta.version?.description || meta.version?.hdr || meta.version?.type || 'không rõ') : String(meta.version ?? 'không rõ'),
      codepage: String(meta.codepage ?? 'không rõ'),
      sourceEntityCount: sourceEntities.length,
      convertedEntityCount: entities.length,
      unknownEntityCount: n(meta.unknownEntityCount),
      blockCount: blockEntries.length,
      layerCount: layerEntries.length,
      textStyleCount: textStyles.entries.length,
      textStats: ctx.textStats,
      mtextExtentsStats: ctx.mtextExtentsStats,
      lwPolylineStats: ctx.lwPolylineStats,
      colorStats: ctx.colorStats,
      rawLayerColorCount: rawTables?.layers?.size || 0,
      rawTextStyleCount: rawTables?.styles?.size || 0,
      rawEntityTrueColorCount: rawTables?.entityColors?.size || 0,
      usedRawDwgTableApi: !!rawTables?.usedRawApi,
      rawTableApiError: rawTables?.error || '',
      directInBrowser: true
    }
  };
}

self.onmessage = async event => {
  const message = event.data || {};
  try {
    if (message.command === 'init') {
      await getEngine();
      postProgress('ready', 'Bộ đọc DWG WebAssembly nội bộ đã sẵn sàng.', 100);
      self.postMessage({ type: 'ready', ...DWG_ENGINE_INFO });
      return;
    }
    if (message.command !== 'open-dwg') return;
    const started = performance.now();
    const engine = await getEngine();
    postProgress('parse', 'Đang giải mã cấu trúc DWG trực tiếp trong trình duyệt…', 20);
    const ptr = engine.dwg_read_data(message.buffer, Dwg_File_Type.DWG);
    if (!ptr) throw new Error('LibreDWG không nhận được cấu trúc DWG hợp lệ hoặc phiên bản DWG này chưa được hỗ trợ.');
    let database;
    let meta = {};
    let rawTables = null;
    try {
      meta.version = engine.dwg_get_version_type(ptr);
      meta.codepage = engine.dwg_get_codepage(ptr);
      postProgress('raw-tables', 'Đang khôi phục màu layer gốc và bảng font DWG…', 30);
      rawTables = extractRawCadTables(engine, ptr);
      postProgress('database', 'Đang tạo cơ sở dữ liệu bản vẽ trong bộ nhớ…', 38);
      if (typeof engine.convertEx === 'function') {
        const converted = engine.convertEx(ptr);
        database = converted.database;
        meta.unknownEntityCount = converted.stats?.unknownEntityCount || 0;
      } else {
        database = engine.convert(ptr);
      }
    } finally {
      try { engine.dwg_free(ptr); } catch { /* memory is released when worker closes */ }
    }
    if (!database) throw new Error('Bộ đọc DWG không tạo được cơ sở dữ liệu bản vẽ.');
    const project = convertDatabase(database, message.fileName || 'BanVe.dwg', meta, rawTables);
    if (!project.entities.length) throw new Error('DWG đã được đọc nhưng chưa lấy được đối tượng 2D phù hợp để hiển thị. Hãy xem thống kê loại đối tượng chưa hỗ trợ.');
    project.dwgImport.elapsedMs = Math.round(performance.now() - started);
    postProgress('done', `Đã đọc ${project.entities.length.toLocaleString('vi-VN')} đối tượng DWG.`, 100);
    self.postMessage({ type: 'result', project, ...DWG_ENGINE_INFO });
  } catch (error) {
    console.error(error);
    self.postMessage({ type: 'error', message: error?.message || String(error), stack: error?.stack || '', ...DWG_ENGINE_INFO });
  }
};
