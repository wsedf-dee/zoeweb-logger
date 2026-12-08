#!/usr/bin/env node
/*
 * Read-only inventory generator for the logger analysis.
 *
 * Loads every vehicle database in assets/ with the application's OWN parser
 * (js/core/fields.js — imported, never modified) and writes:
 *   - inventory-summary.json           : counts used in DIAGNOSTIC_PARAMETER_INVENTORY.md
 *   - battery-charging-parameters.csv  : read-only battery / charging / 12V-DCDC
 *                                        candidates (ECU + keyword filter)
 *   - with --full <file.csv>           : every field of every car (~58k rows,
 *                                        ~10 MB; not committed on purpose)
 *
 * Usage (from the repository root):
 *   node docs/logger-analysis/generate-inventory.mjs [--full /tmp/all-fields.csv]
 * No dependencies beyond Node 18+. Talks to no vehicle; reads CSV files only.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FieldRegistry, parseCsv } from '../../js/core/fields.js';
import { Sid } from '../../js/core/sid.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = dirname(fileURLToPath(import.meta.url));
const CARS = ['ZOE', 'ZOE_Ph2', 'Twingo_3_Ph2', 'Twizy'];

const read = p => (existsSync(p) ? readFileSync(p, 'utf8') : null);

/* ---- service classification of a request id ---- */
function service(req) {
  if (!req) return 'free-frame';
  if (req === '999999') return 'placeholder (999999)';
  const s = req.substring(0, 2);
  return {
    '10': '10 DiagnosticSessionControl', '11': '11 ECUReset', '14': '14 ClearDTC',
    '19': '19 ReadDTC', '21': '21 ReadDataByLocalId (KWP)', '22': '22 ReadDataByIdentifier',
    '27': '27 SecurityAccess', '2e': '2E WriteDataByIdentifier', '2f': '2F IOControl',
    '30': '30 IOControlByLocalId (KWP)', '31': '31 RoutineControl', '3b': '3B WriteDataByLocalId (KWP)',
    '3e': '3E TesterPresent', '04': '04 ClearDiagInfo (KWP)', '17': '17 ReadDTC (KWP)',
  }[s] || `${s} other`;
}
const READ_SERVICES = new Set(['21', '22']);
const isReadOnly = f => !f.isIsoTp || READ_SERVICES.has(f.requestId.substring(0, 2));

/* ---- functional category (keyword + ECU based; heuristic, see report) ---- */
const CATS = [
  ['cell-voltage', /cell ?volt|cellvolt|cell_volt|tension cellule|cell [0-9]+ v|voltage cell/i],
  ['cell-balancing', /balanc/i],
  ['battery-temperature', /(module|cell|battery|bat|hv|lbc|pack).*temp|temp.*(module|cell|battery|pack)|compartment/i],
  ['battery-soc-soh-energy', /\bsoc\b|soh|state of (charge|health)|available energy|energy|kwh|capacity|ah\b/i],
  ['battery-voltage-current', /(battery|bat|hv|pack|traction).*(volt|current|amp)|(volt|current).*(battery|bat|hv|pack)|isolation|insulation/i],
  ['charging', /charg|pilot|plug|mains|phase|ground resist|supervisor|evse|cp_|proximity|completion|ac ?current|dc ?current|obc|bcb/i],
  ['12v-dcdc', /12 ?v|14 ?v|dc.?dc|dcdc|aux.*batt|low voltage/i],
  ['thermal-climate', /temp|clim|hvac|heat|cool|fan|refriger|evaporat|compressor|ptc|pump/i],
  ['drivetrain-motor', /torque|rpm|motor|inverter|engine speed|pedal|regen|brake/i],
  ['vehicle-speed-odometer', /speed|odometer|mileage|kilomet|distance|trip/i],
  ['identification-config', /serial|vin|part ?number|version|software|hardware|supplier|calibration|config|diag(nostic)? ?(id|version)|date|identif/i],
  ['counters-statistics', /counter|count|number of|nb |total|cumul|histo|time|hour|duration/i],
  ['status-flags', /state|status|mode|flag|request|fault|failure|error|warning|alert/i],
];
const BATTERY_ECUS = /^(LBC|LBC2|LBC-\(EV\))$/;
const CHARGER_ECUS = /^(BCB-OBC|BCB|VCCU|PLC-PLGW)$/;
function category(f, ecuMn) {
  const n = `${f.name} ${f.unit}`;
  if (/^(sessioncontrol|startdiagnosticsession|ecureset|testerpresent|securityaccess|cleardiag|readdtc)/i.test(f.name.replace(/[ _.]/g, ''))) return 'protocol-control';
  for (const [c, re] of CATS) if (re.test(n)) return c;
  if (BATTERY_ECUS.test(ecuMn)) return 'battery-other';
  if (CHARGER_ECUS.test(ecuMn)) return 'charging';
  return 'other';
}

const csvEsc = v => {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};

const rows = [];
const summary = { generatedFrom: 'assets/*/ (CanZE databases) via js/core/fields.js', cars: {} };

for (const car of CARS) {
  const dir = join(ROOT, 'assets', car);
  const reg = new FieldRegistry();
  const ecus = parseCsv(read(join(dir, '_Ecus.csv')))
    .filter(c => c.length >= 9)
    .map(c => ({ name: c[0], from: (c[3] || '').toLowerCase(), to: (c[4] || '').toLowerCase(), mn: c[5], sessReq: c[9] === '1' }));
  const ecuByFrom = new Map(ecus.map(e => [e.from, e]));
  const fr = read(join(dir, '_Frames.csv')); if (fr) reg.loadFramesCsv(fr);
  const general = read(join(dir, '_Fields.csv'));
  if (general) reg.loadFieldsCsv(general);
  // same order as VehicleDb.load(): per-ECU files after _Fields.csv (first SID wins)
  for (const e of ecus) {
    if (!e.mn || e.mn === '-') continue;
    const t = read(join(dir, `${e.mn}_Fields.csv`));
    if (t) reg.loadFieldsCsv(t);
  }

  const s = {
    ecusListed: ecus.length,
    ecusWithFieldFile: ecus.filter(e => e.mn && e.mn !== '-' && existsSync(join(dir, `${e.mn}_Fields.csv`))).length,
    fieldsTotal: reg.all.length,
    freeFrameFields: 0, isoTpFields: 0, readOnlyIsoTpFields: 0, placeholderFields: 0,
    nonReadServiceFields: 0, uniqueReadRequests: 0, uniqueFreeFrames: 0,
    byService: {}, byEcu: {}, byCategory: {}, wellKnownSidResolved: 0, wellKnownSidMissing: [],
    wellKnownSidPlaceholder: [], freeFramesWithoutInterval: 0,
  };
  const reqSet = new Set(), frameSet = new Set();
  for (const f of reg.all) {
    const ecu = ecuByFrom.get(f.frameIdHex);
    const mn = f.frameIdHex === '800' ? 'VFC' : (ecu?.mn || (f.isIsoTp ? `unknown(${f.frameIdHex})` : `free:${reg.freeFrames.get(f.frameIdHex)?.ecu || '?'}`));
    const svc = service(f.requestId);
    const cat = category(f, mn);
    s.byService[svc] = (s.byService[svc] || 0) + 1;
    s.byEcu[mn] = (s.byEcu[mn] || 0) + 1;
    s.byCategory[cat] = (s.byCategory[cat] || 0) + 1;
    if (!f.isIsoTp) { s.freeFrameFields++; frameSet.add(f.frameIdHex); if (!reg.freeFrames.has(f.frameIdHex)) s.freeFramesWithoutInterval++; }
    else if (f.requestId === '999999') s.placeholderFields++;
    else { s.isoTpFields++; if (isReadOnly(f)) { s.readOnlyIsoTpFields++; reqSet.add(`${f.frameIdHex}.${f.requestId}`); } else s.nonReadServiceFields++; }
    rows.push({
      car, ecu: mn, sid: f.sid, frame: f.frameIdHex, request: f.requestId, response: f.responseId,
      service: svc, readOnly: isReadOnly(f) && f.requestId !== '999999' ? 'yes' : 'no',
      bits: `${f.from}-${f.to}`, width: f.to - f.from + 1,
      type: f.isString ? 'string' : f.isHexString ? 'hex' : f.isSigned ? 'signed' : 'unsigned',
      resolution: f.resolution, offset: f.offset, decimals: f.decimals, unit: f.unit,
      category: cat, name: f.name, enum: f.list,
      frameIntervalMs: f.isIsoTp ? '' : (reg.freeFrames.get(f.frameIdHex)?.interval ?? ''),
    });
  }
  s.uniqueReadRequests = reqSet.size;
  s.uniqueFreeFrames = frameSet.size;
  for (const [k, sid] of Object.entries(Sid)) {
    if (sid.startsWith('800.')) continue; // virtual, computed in app
    const f = reg.getBySid(sid);
    if (!f) s.wellKnownSidMissing.push(k);
    else if (f.requestId === '999999') s.wellKnownSidPlaceholder.push(k);
    else s.wellKnownSidResolved++;
  }
  summary.cars[car] = s;
}

const BC_CATS = new Set(['cell-voltage', 'cell-balancing', 'battery-temperature', 'battery-soc-soh-energy',
  'battery-voltage-current', 'battery-other', 'charging', '12v-dcdc']);
const BC_ECUS = /^(LBC|LBC2|LBC-\(EV\)|BCB-OBC|VCCU|PLC-PLGW|EVC|EVC-HCM-VCM|\(H\)-EVC|PEB|INV-ME|free:.*)$/;
const bcRows = rows.filter(r => r.readOnly === 'yes' && BC_CATS.has(r.category) && BC_ECUS.test(r.ecu));

const cols = ['car', 'ecu', 'sid', 'frame', 'request', 'response', 'service', 'readOnly', 'bits', 'width', 'type',
  'resolution', 'offset', 'decimals', 'unit', 'category', 'frameIntervalMs', 'name', 'enum'];
const toCsv = list => cols.join(',') + '\n' + list.map(r => cols.map(c => csvEsc(r[c])).join(',')).join('\n') + '\n';
writeFileSync(join(OUT, 'battery-charging-parameters.csv'), toCsv(bcRows));
const fullIdx = process.argv.indexOf('--full');
if (fullIdx > 0 && process.argv[fullIdx + 1]) writeFileSync(process.argv[fullIdx + 1], toCsv(rows));
summary.batteryChargingCandidates = {};
for (const r of bcRows) {
  const k = summary.batteryChargingCandidates[r.car] ||= { total: 0, byCategory: {} };
  k.total++; k.byCategory[r.category] = (k.byCategory[r.category] || 0) + 1;
}
writeFileSync(join(OUT, 'inventory-summary.json'), JSON.stringify(summary, null, 2) + '\n');
console.log(`parsed ${rows.length} fields; ${bcRows.length} battery/charging candidates written`);
for (const [car, s] of Object.entries(summary.cars)) {
  console.log(car, { fields: s.fieldsTotal, free: s.freeFrameFields, isoTp: s.isoTpFields, ro: s.readOnlyIsoTpFields,
    placeholder: s.placeholderFields, reqs: s.uniqueReadRequests, frames: s.uniqueFreeFrames, sidOK: s.wellKnownSidResolved,
    sidMissing: s.wellKnownSidMissing.length, sidPh: s.wellKnownSidPlaceholder.length });
}
