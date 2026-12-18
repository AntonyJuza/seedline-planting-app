// Seedline: Ender 3 (Marlin) moves the head, an ESP32 drops seeds and waters.
// Both talk over Web Serial (Chrome/Edge on localhost).
//
// Z is never homed. On the first run the drop height is set by hand and
// called Z_REF; the app then remembers the nozzle's Z so later runs start
// without touching the Z screw. Drop Z = Z_REF + dropZ, travel = drop + safeZ.

const Z_REF = 20; // coordinate given to the hand-set drop height (keeps Z positive)

const defaults = {
  cols: 5, rows: 5, x0: 46, y0: 61, dx: 28, dy: 28, safeZ: 15, dropZ: 0, feed: 3000,
  baud: 115200, lineEnding: '\n', ackText: 'ok', homeOnStart: true, homeCommand: 'G28 X Y',
  absoluteCommand: 'G90', unitsCommand: 'G21', moveCommand: 'G0', waitCommand: 'M400',
  dropCommands: '', afterCommands: '', maxX: 220, maxY: 220, confirmBeforeRun: true,
  seedsPerHole: 1, waterMs: 1500, settleMs: 500, zFeed: 300,
  shakes: 4, bedShakes: 40, shakeMm: 1, shakeFeed: 6000,
  bedShakeMm: 0.3, bedShakeAccel: 2500, bedShakeJerk: 10, parkAtEnd: true, espName: '',
  useProbe: true, probeDx: 0, probeDy: 0, probeZ: 0
};
const SETTINGS_KEY = 'seedline-settings-v4', Z_KEY = 'seedline-z';
const keys = Object.keys(defaults);
const settings = {...defaults, ...load(SETTINGS_KEY, {})};
let excluded = new Set();
let busy = false, stopRequested = false, toastTimer;
const $ = id => document.getElementById(id);
const fieldIds = keys.filter(k => $(k));

function load(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}
function save(key, value) {
  try { value === null ? localStorage.removeItem(key) : localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

// ---------------------------------------------------------------- serial

class SerialLink {
  constructor(name) { this.name = name; this.port = null; this.reader = null; this.writer = null; this.buf = ''; }
  get open() { return !!this.port; }
  async openPort(port, baud) {
    this.port = port;
    await port.open({baudRate: baud});
    this.writer = port.writable.getWriter();
    this.reader = port.readable.getReader();
    this.decoder = new TextDecoder();
    this.buf = ''; this.pending = null;
  }
  async writeLine(text, ending = '\n') {
    await this.writer.write(new TextEncoder().encode(text + ending));
  }
  async disconnect() {
    const step = async f => { try { await f(); } catch {} };
    if (this.reader) { await step(() => this.reader.cancel()); await step(() => this.reader.releaseLock()); }
    if (this.writer) { await step(() => this.writer.releaseLock()); }
    if (this.port) { await step(() => this.port.close()); }
    this.port = this.reader = this.writer = this.pending = null;
  }
  // Next line, or null after timeoutMs. A read still waiting is kept for later.
  async readLine(timeoutMs = Infinity) {
    const end = Date.now() + timeoutMs;
    while (true) {
      const i = this.buf.indexOf('\n');
      if (i >= 0) {
        const line = this.buf.slice(0, i).replace(/\0/g, '').trim();
        this.buf = this.buf.slice(i + 1);
        return line;
      }
      if (!this.pending) this.pending = this.reader.read();
      const left = end - Date.now();
      if (left <= 0) return null;
      const result = await (left === Infinity ? this.pending
        : Promise.race([this.pending, sleep(left).then(() => null)]));
      if (result === null) return null;
      this.pending = null;
      if (result.done) throw new Error(`${this.name} connection closed.`);
      this.buf += this.decoder.decode(result.value, {stream: true});
    }
  }
  // Lines received within ms (for probing).
  async collect(ms) {
    const out = [], end = Date.now() + ms;
    for (let line; (line = await this.readLine(end - Date.now())) !== null;) if (line) out.push(line);
    return out;
  }
  // Send one line and wait for a reply line accepted by isReply.
  async send(command, isReply, ending = '\n') {
    if (!this.open) throw new Error(`${this.name} is not connected.`);
    await this.writeLine(command, ending);
    while (true) {
      const line = await this.readLine();
      if (!line) continue;
      if (this.onLine) this.onLine(line);
      if (/^(Error|!!)/i.test(line)) throw new Error(line);
      if (/home/i.test(line) && /first/i.test(line)) throw new Error(`Printer refused: ${line}`);
      if (isReply(line)) return line;
    }
  }
}

let unknownPorts = []; // allowed devices that are neither printer nor seed controller
let printer = new SerialLink('Printer');
let esp = new SerialLink('Seed controller');
const espOnLine = line => { if (/^DETECTED/.test(line)) log(`  sensor: ${line}`); };

const ack = line => line.toLowerCase().startsWith(String(settings.ackText || 'ok').toLowerCase());
const espReply = line => line.startsWith('OK') || line.startsWith('FAIL');

async function g(command) {
  if (!command || command.trim().startsWith(';')) return;
  await printer.send(command.trim(), ack, settings.lineEnding);
}
const espSend = command => esp.send(command, espReply);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------- UI helpers

function log(text) {
  const el = $('runLog');
  const t = new Date().toLocaleTimeString([], {hour12: false});
  el.textContent += `${t}  ${text}\n`;
  if (el.textContent.length > 20000) el.textContent = el.textContent.slice(-15000);
  el.scrollTop = el.scrollHeight;
}
function showToast(message) {
  const t = $('toast'); t.textContent = message; t.classList.add('visible');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('visible'), 2600);
}
// Modal question; resolves with the index of the clicked button (-1 on Esc).
function ask(title, text, buttons) {
  return new Promise(resolve => {
    const d = $('askDialog');
    $('askTitle').textContent = title;
    $('askText').textContent = text;
    const row = $('askButtons'); row.replaceChildren();
    buttons.forEach((label, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'button ' + (i === 0 ? 'button-primary' : 'button-outline');
      b.textContent = label;
      b.addEventListener('click', () => { d.close(); resolve(i); });
      row.append(b);
    });
    d.oncancel = () => resolve(-1);
    d.showModal();
  });
}

function readInputs() {
  for (const key of fieldIds) {
    const el = $(key);
    settings[key] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? (el.value === '' ? '' : Number(el.value)) : el.value;
  }
  save(SETTINGS_KEY, settings);
}
function fillInputs() {
  for (const key of fieldIds) {
    const el = $(key);
    if (el.type === 'checkbox') el.checked = Boolean(settings[key]); else el.value = settings[key] ?? '';
  }
}
function showZ() {
  const z = load(Z_KEY, null);
  $('zMemory').value = z === null ? 'unknown — set by hand' : `${fmt(z - Z_REF - Number(settings.dropZ))} above drop height`;
}

function valid() {
  const nums = ['cols', 'rows', 'dx', 'dy', 'safeZ', 'dropZ', 'feed', 'x0', 'y0', 'maxX', 'maxY',
    'seedsPerHole', 'waterMs', 'settleMs', 'zFeed', 'shakes', 'bedShakes', 'shakeMm', 'shakeFeed',
    'bedShakeMm', 'bedShakeAccel', 'bedShakeJerk'];
  const s = settings;
  return nums.every(k => Number.isFinite(Number(s[k]))) && s.cols >= 1 && s.rows >= 1 && s.dx > 0 && s.dy > 0 &&
    s.cols <= 30 && s.rows <= 40 && s.x0 >= 0 && s.y0 >= 0 && s.safeZ > 0 && s.zFeed > 0 &&
    s.x0 + (s.cols - 1) * s.dx <= s.maxX && s.y0 + (s.rows - 1) * s.dy <= s.maxY &&
    s.dropZ > -Z_REF && s.seedsPerHole >= 0 && s.waterMs >= 0 && s.waterMs <= 10000;
}
function needsEsp() { return settings.seedsPerHole > 0 || settings.waterMs > 0; }
function dropAbs() { return Z_REF + Number(settings.dropZ); }
function travelAbs() { return dropAbs() + Number(settings.safeZ); }

function activeHoles() {
  const out = []; let n = 0;
  for (let r = 0; r < settings.rows; r++) {
    const order = Array.from({length: settings.cols}, (_, c) => c);
    if (r % 2) order.reverse();
    for (const c of order) {
      n++;
      if (!excluded.has(`${r},${c}`))
        out.push({r, c, index: n, x: Number(settings.x0) + c * Number(settings.dx), y: Number(settings.y0) + r * Number(settings.dy)});
    }
  }
  return out;
}
function fmt(n) { return Number(n).toFixed(2).replace(/\.00$/, ''); }
function expand(template, h) {
  return template.replace(/\{(safeZ|feed|x|y|z|index|row|col)\}/g, (_, k) => fmt(({
    safeZ: travelAbs(), feed: settings.feed, x: h.x, y: h.y, z: dropAbs(), index: h.index, row: h.r + 1, col: h.c + 1
  })[k]));
}
const lines = text => String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);

// ---------------------------------------------------------------- G-code preview

function shakeLines(axis, center, times, mm = Number(settings.shakeMm)) {
  const out = [];
  for (let i = 0; i < times; i++)
    out.push(`G0 ${axis}${fmt(center + mm)} F${fmt(settings.shakeFeed)}`,
             `G0 ${axis}${fmt(center - mm)} F${fmt(settings.shakeFeed)}`);
  out.push(`G0 ${axis}${fmt(center)} F${fmt(settings.shakeFeed)}`, 'M400');
  return out;
}
// Fast bed shake: acceleration and jerk raised only while it runs.
function bedShakeSetup() {
  return [`M201 Y${fmt(settings.bedShakeAccel)}`, `M204 T${fmt(settings.bedShakeAccel)}`, `M205 Y${fmt(settings.bedShakeJerk)}`];
}
function bedShakeLines(y) { return shakeLines('Y', y, settings.bedShakes, Number(settings.bedShakeMm)); }
function zLine(z) { return `G0 Z${fmt(z)} F${fmt(settings.zFeed)}`; }

function makeGcode() {
  if (!valid()) return '; Check values and configured X/Y travel limits';
  const holes = activeHoles(), s = settings;
  const out = ['; Seedline planting pattern', `; ${s.cols} columns x ${s.rows} rows | ${holes.length} placements`,
    s.unitsCommand, s.absoluteCommand,
    s.useProbe ? '; Z: lower until the height switch clicks = drop height (G92)' : `; Z: hand-set drop height (or remembered Z) -> G92 Z${fmt(Z_REF)}`];
  if (s.homeOnStart && s.homeCommand.trim()) out.push(s.homeCommand.trim());
  out.push(zLine(travelAbs()));
  for (const h of holes) {
    out.push('', `; Hole ${h.index} | row ${h.r + 1}, column ${h.c + 1}`,
      `${s.moveCommand} X${fmt(h.x)} Y${fmt(h.y)} F${fmt(s.feed)}`, s.waitCommand,
      zLine(dropAbs()), s.waitCommand);
    if (s.seedsPerHole > 0) {
      out.push(`; seed controller: S x${s.seedsPerHole} (drop seed, wait for sensor)`);
      if (s.shakes > 0) out.push(...shakeLines('X', h.x, s.shakes));
    }
    out.push(...lines(expand(s.dropCommands, h)));
    if (s.waterMs > 0) out.push(`; seed controller: P ${s.waterMs} (water)`);
    out.push(zLine(travelAbs()), s.waitCommand, ...lines(expand(s.afterCommands, h)));
  }
  if (holes.length && s.bedShakes > 0) out.push('', '; Shake the bed fast (the app restores the printer\'s own M201/M204/M205 afterwards)',
    'M400', ...bedShakeSetup(), ...bedShakeLines(holes.at(-1).y), 'M501 ; or resend the saved M201/M204/M205 lines');
  if (s.parkAtEnd) out.push('', '; Tray to the front', `${s.moveCommand} X0 Y${fmt(s.maxY)} F${fmt(s.feed)}`, s.waitCommand);
  return out.filter(Boolean).join('\n').trim() + '\n';
}

// ---------------------------------------------------------------- render

function render() {
  readInputs();
  if (settings.cols * settings.rows < excluded.size) excluded.clear();
  renderGrid();
  const code = makeGcode();
  $('gcodePreview').textContent = code;
  $('lineCount').textContent = `${code.trim() ? code.trim().split('\n').length : 0} lines`;
  const total = settings.cols * settings.rows, active = activeHoles().length;
  $('holeCount').textContent = total;
  $('activeCount').textContent = active;
  $('summaryTargets').textContent = `${active} ${active === 1 ? 'hole' : 'holes'}`;
  $('dimensionLabel').textContent = `${fmt(Math.max(0, (settings.cols - 1) * settings.dx))} × ${fmt(Math.max(0, (settings.rows - 1) * settings.dy))} mm span`;
  $('seedActionLabel').textContent = !needsEsp() ? 'Movement only'
    : `${settings.seedsPerHole} seed · ${settings.waterMs / 1000} s water`;
  const espMissing = needsEsp() && !esp.open;
  $('runBtn').disabled = !printer.open || espMissing || busy || active === 0 || !valid() || !String(settings.ackText).trim();
  $('runFootnote').textContent =
    !valid() ? 'Pattern is invalid or exceeds configured X/Y travel.'
    : !printer.open ? 'Connect the printer to enable sending.'
    : espMissing ? 'Connect the seed controller, or set seeds and water to 0 for a movement test.'
    : !String(settings.ackText).trim() ? 'Set the printer acknowledgement text in Settings.'
    : 'Review the path before starting.';
  for (const id of ['testSeedBtn', 'testWaterBtn']) $(id).disabled = !esp.open || busy;
  $('testShakeBtn').disabled = $('testBedBtn').disabled = !printer.open || busy;
  $('forgetBtn').hidden = !unknownPorts.length;
  $('forgetBtn').disabled = busy;
  showZ();
}

function renderGrid() {
  const area = $('trayArea'); area.replaceChildren();
  const grid = document.createElement('div');
  grid.className = 'tray-grid';
  grid.style.gridTemplateColumns = `repeat(${Math.max(1, settings.cols)}, auto)`;
  for (let r = 0; r < settings.rows; r++) for (let c = 0; c < settings.cols; c++) {
    const id = `${r},${c}`, skipped = excluded.has(id);
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'hole-button' + (skipped ? ' skipped' : '') + (r === 0 && c === 0 ? ' first' : '');
    b.setAttribute('aria-label', `Row ${r + 1}, column ${c + 1}${skipped ? ', skipped' : ' included'}`);
    b.title = `Row ${r + 1}, column ${c + 1} · X ${fmt(Number(settings.x0) + c * Number(settings.dx))}, Y ${fmt(Number(settings.y0) + r * Number(settings.dy))} mm`;
    b.addEventListener('click', () => { skipped ? excluded.delete(id) : excluded.add(id); render(); });
    grid.append(b);
  }
  area.append(grid);
  $('selectAllBtn').textContent = excluded.size ? 'Select all holes' : 'Skip all holes';
}

function showTab(tab) {
  const isSettings = tab === 'settings';
  $('setupPage').hidden = isSettings; $('settingsPage').hidden = !isSettings;
  document.querySelectorAll('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  $('crumbCurrent').textContent = isSettings ? 'Settings' : 'Tray setup';
}

function updateConnection() {
  const on = printer.open;
  document.querySelector('.connection-card').classList.toggle('connected', on);
  $('railDot').style.background = on ? '#b9d86c' : '';
  $('railConnection').textContent = on ? 'Printer connected' : 'Printer offline';
  $('railPort').textContent = on ? (printer.label || 'USB serial ready') : 'Not found';
  const any = printer.open || esp.open;
  $('connectBtn').querySelector('span').textContent = any ? 'Disconnect all' : 'Find devices';
  $('connectSettingsBtn').textContent = any ? 'Disconnect all' : 'Find devices';
  $('espDot').style.background = esp.open ? '#b9d86c' : '';
  $('espConnection').textContent = esp.open ? `Seed controller ${esp.label || ''}` : 'Seed controller offline';
  $('espPort').textContent = esp.open ? (esp.chip ? `chip ${esp.chip}` : 'old firmware, no name') : 'Not found';
  $('renameBtn').disabled = !esp.open || busy || !esp.chip;
  $('teachProbeBtn').disabled = $('testProbeBtn').disabled = !printer.open || !esp.open || busy;
  if (!busy) {
    $('runState').classList.toggle('ready', on);
    $('runState').innerHTML = on ? '<i></i> CONNECTED' : '<i></i> NOT CONNECTED';
  }
  render();
}

// ---------------------------------------------------------------- auto-detect

// Open a port and ask what it is: Marlin answers M115 with FIRMWARE_NAME,
// the seed controller answers I with "ID <name> chip=<id>".
async function identifyPort(port) {
  const link = new SerialLink('?');
  try { await link.openPort(port, Number(settings.baud)); }
  catch (e) { return {error: e.message}; }
  let got = [], problem = '';
  try {
    await link.writeLine('M115');
    got = await link.collect(1500);
    const fw = got.find(l => l.includes('FIRMWARE_NAME'));
    if (fw || got.some(l => l.startsWith('ok'))) {
      const machine = (fw || '').match(/MACHINE_TYPE:(.+?)(\s+[A-Z_]+:|$)/);
      link.name = 'Printer'; link.label = machine ? machine[1].trim() : 'Marlin';
      await link.collect(300); // drop late replies so they are not taken as acks
      return {kind: 'printer', link};
    }
    await sleep(1000);              // an ESP32 resets when the port opens
    got = got.concat(await link.collect(300));
    await link.writeLine('I');
    got = got.concat(await link.collect(1500));
    const id = got.filter(l => l.startsWith('ID ')).at(-1);
    if (id || got.some(l => l.startsWith('FAIL') || l.startsWith('OK') || l.startsWith('DETECTED'))) {
      const m = (id || '').match(/^ID (\S+)(?: chip=(\S+))?/);
      link.name = 'Seed controller'; link.label = m ? m[1] : '(no name)'; link.chip = m && m[2];
      await link.collect(300);
      return {kind: 'esp', link};
    }
  } catch (e) { problem = e.message; }
  await link.disconnect();
  const said = got.filter(l => /[\x20-\x7e]{3}/.test(l)).slice(-3).join(' | ').slice(0, 160);
  return {kind: 'unknown', said: problem || said || 'nothing'};
}

async function findDevices() {
  if (!('serial' in navigator)) { showToast('Web Serial is unavailable. Open this app in Chrome or Edge using localhost.'); return; }
  if (busy) return;
  busy = true; render();
  try {
    const ports = await navigator.serial.getPorts();
    if (!ports.length) { log('No USB devices allowed yet: click "Add USB device" and pick the CH340 (printer), then again for the seed controller.'); return; }
    log(`Checking ${ports.length} USB device(s)…`);
    const describe = port => {
      const i = port.getInfo(), hex = n => (n ?? 0).toString(16).padStart(4, '0');
      return ({0x1a86: 'CH340', 0x10c4: 'CP210x'})[i.usbVendorId] || `USB ${hex(i.usbVendorId)}:${hex(i.usbProductId)}`;
    };
    const check = async port => {
      const name = describe(port);
      const pending = identifyPort(port);
      const result = await Promise.race([pending, sleep(12000).then(() => ({kind: 'timeout'}))]);
      if (result.kind === 'timeout') pending.then(r => r.link && r.link.disconnect()); // free the port later
      if (result.kind === 'unknown' && /lost/i.test(result.said)) {
        result.kind = 'lost'; // stale handle in Chrome, not a foreign device: do not offer to forget it
        log(`  ${name}: Chrome lost this device. Close other programs using it, then reload this page (or unplug and plug it in again).`);
      }
      if (result.kind === 'unknown') log(`  ${name}: did not answer as a printer or seed controller (said: ${result.said})`);
      if (result.kind === 'timeout') log(`  ${name}: no answer within 12 s (unplug and plug it in again)`);
      if (result.error) log(`  ${name}: could not open (${result.error}). Close other programs using it.`);
      return result;
    };
    const toCheck = ports.filter(p => p !== printer.port && p !== esp.port);
    const found = await Promise.all(toCheck.map(check));
    unknownPorts = toCheck.filter((_, i) => found[i].kind === 'unknown');
    if (unknownPorts.length) log(`  Not needed here? Click "Forget others" so ${unknownPorts.length === 1 ? 'it is' : 'they are'} not checked again.`);
    const printers = found.filter(f => f.kind === 'printer').map(f => f.link);
    const esps = found.filter(f => f.kind === 'esp').map(f => f.link);
    for (const l of printers) log(`  found printer: ${l.label}`);
    for (const l of esps) log(`  found seed controller: ${l.label}${l.chip ? ` (chip ${l.chip})` : ''}`);
    const keep = [];
    if (!printer.open && printers.length) { printer = printers[0]; keep.push(printer); }
    if (!esp.open && esps.length) {
      const wanted = String(settings.espName || '').trim();
      const pick = wanted ? esps.find(l => l.label === wanted) : esps[0];
      if (pick) { esp = pick; esp.onLine = espOnLine; keep.push(esp); }
      else log(`  no seed controller named "${wanted}". Change the name in Settings or leave it empty.`);
      if (!wanted && esps.length > 1) log('  more than one seed controller: set its name in Settings to choose.');
    }
    for (const l of [...printers, ...esps]) if (!keep.includes(l)) await l.disconnect();
    if (printer.open) log(`Printer connected: ${printer.label}`);
    if (esp.open) log(`Seed controller connected: ${esp.label}`);
    // The printer's CH340 has no serial number, so Chrome drops its permission after a
    // replug, a Chrome restart or "Forget": say so instead of just "not found".
    const hasCh340 = ports.some(p => p.getInfo().usbVendorId === 0x1a86);
    if (!printer.open) log(hasCh340
      ? 'Printer not found.'
      : 'Printer not allowed: click "Add USB device" and pick the CH340 (USB Serial). Chrome forgets it after a replug or restart.');
    if (!esp.open) log('Seed controller not found.');
    if ((!printer.open && hasCh340) || !esp.open) log('  Missing one? Click "Add USB device" and pick it.');
  } catch (e) {
    log(`ERROR while finding devices: ${e.message}`);
  } finally { busy = false; updateConnection(); }
}

async function addDevice() {
  if (!('serial' in navigator)) { showToast('Web Serial is unavailable. Open this app in Chrome or Edge using localhost.'); return; }
  try {
    // CH340 (printer board) and CP210x (ESP32 boards); others via "Show all"
    await navigator.serial.requestPort({filters: [{usbVendorId: 0x1a86}, {usbVendorId: 0x10c4}]});
  } catch (e) { if (e.name !== 'NotFoundError') showToast(e.message); return; }
  await findDevices();
}

async function disconnectAll() {
  if (busy) { showToast('Stop the run before disconnecting.'); return; }
  for (const link of [printer, esp]) if (link.open) { await link.disconnect(); log(`${link.name} disconnected.`); }
  updateConnection();
}

async function renameEsp() {
  const name = $('newEspName').value.trim().replace(/\s+/g, '-');
  if (!esp.open || !name) { showToast('Connect a seed controller and type a name.'); return; }
  await manual('rename', async () => {
    const reply = await espSend(`N ${name}`);
    if (!reply.startsWith('OK')) throw new Error(reply);
    esp.label = name; settings.espName = name; fillInputs(); readInputs();
    log(`Seed controller renamed to ${name}.`);
    showToast(`Seed controller is now "${name}".`);
  });
  updateConnection();
}

// ---------------------------------------------------------------- machine steps

async function moveZ(z) {
  save(Z_KEY, null); // unknown until the move has finished
  await g(zLine(z));
  await g('M400');
  save(Z_KEY, z);
  showZ();
}
async function shake(axis, center, times) {
  for (const line of shakeLines(axis, center, times)) await g(line);
}
// Send a command and return the lines before its "ok" (for M503).
async function printerQuery(command) {
  await printer.writeLine(command, settings.lineEnding);
  const out = [], end = Date.now() + 3000;
  for (let line; (line = await printer.readLine(end - Date.now())) !== null;) {
    if (line.toLowerCase().startsWith('ok')) break;
    if (line) out.push(line);
  }
  return out;
}
async function bedShake(y) {
  await g('M400');
  const saved = (await printerQuery('M503')).map(l => l.replace('echo:', '').trim())
    .filter(l => /^M20[145] /.test(l));
  try {
    for (const line of bedShakeSetup()) await g(line);
    for (const line of bedShakeLines(y)) await g(line);
  } finally {
    await g('M400');
    if (saved.length === 3) { for (const line of saved) await g(line); }
    else await g('M501'); // fallback: reload the printer's saved settings
  }
}
async function home() {
  if (settings.homeOnStart && settings.homeCommand.trim()) {
    log(`Homing: ${settings.homeCommand.trim()}`);
    await g(settings.homeCommand.trim());
  }
  await g(settings.absoluteCommand);
}

// Returns false if the user cancelled.
// ---------------------------------------------------------------- height switch
// Limit switch beside the nozzle (ESP32 GPIO23), mounted so it clicks when the
// nozzle is at drop height. probeZ = nozzle height above drop height at the click (0).
const PROBE_MAX = 80, PROBE_FEED = 300;
const probeReady = () => settings.useProbe && Number.isFinite(Number(settings.probeZ || 0));

async function sensorNear() {
  const reply = await espSend('H');
  if (reply.startsWith('FAIL')) throw new Error('The seed controller firmware has no height switch (H). Upload the new sketch.');
  return reply.endsWith('height=1');
}
function probeSpot() {
  const x = Number(settings.x0) + Number(settings.probeDx || 0), y = Number(settings.y0) + Number(settings.probeDy || 0);
  if (x < 0 || x > settings.maxX || y < 0 || y > settings.maxY) throw new Error(`Probe spot X${fmt(x)} Y${fmt(y)} is outside the bed.`);
  return {x, y};
}
// Lower from coordinate z until the sensor sees the cube; returns that Z.
async function probe(z, floor = null) {
  const to = async nz => { await g(`G0 Z${fmt(nz)} F${PROBE_FEED}`); await g('M400'); z = nz; };
  save(Z_KEY, null);
  for (let lifted = 0; await sensorNear(); lifted += 2) {
    if (lifted >= 20) throw new Error('The height switch stays pressed. Check it is free and wired to C + NO.');
    await to(z + 2);
  }
  for (const step of [0.5, 0.1]) {
    for (let travel = 0; !(await sensorNear()); travel += step) {
      if (stopRequested) throw new Error('Stopped.');
      if (travel >= PROBE_MAX) throw new Error('The height switch never clicked. Is the tray in place?');
      if (floor !== null && z - step < floor) {
        await to(Math.max(z, floor + 5));
        throw new Error('The height switch did not click before the nozzle reached the cube: move the switch a little lower.');
      }
      await to(Math.round((z - step) * 100) / 100);
    }
    if (step === 0.5) { await to(z + 1); while (await sensorNear()) await to(z + 0.5); }
  }
  return z;
}
async function goToProbeSpot() {
  const s = probeSpot();
  await g(`${settings.moveCommand} X${fmt(s.x)} Y${fmt(s.y)} F${fmt(settings.feed)}`);
  await g('M400');
}
// Find the drop height with the height switch: no Z screw, no questions.
async function autoZ() {
  log('Finding the drop height with the height switch…');
  await g('G92 Z100');                       // Z unknown: any coordinate works for now
  await g(`G0 Z110 F${fmt(settings.zFeed)}`);  // lift 10 mm before homing X/Y
  await g('M400');
  await home();
  await goToProbeSpot();
  const hit = await probe(110);
  await g(`G92 Z${fmt(Z_REF + Number(settings.probeZ || 0))}`);
  await moveZ(travelAbs());
  log(`  switch clicked: the nozzle started ${fmt(100 + Number(settings.probeZ || 0) - hit)} mm above drop height.`);
}
async function teachProbe() {
  if (!printer.open || !esp.open) { showToast('Connect the printer and the seed controller first.'); return; }
  await manual('teach', async () => {
    if (await ask('Measure the height switch',
      'Push the tray against the front stops. Then raise the nozzle well above the cubes (turn the Z screw).',
      ['Home X/Y', 'Cancel']) !== 0) return;
    await g(settings.unitsCommand); await g(settings.absoluteCommand);
    await home();
    await g(`${settings.moveCommand} X${fmt(settings.x0)} Y${fmt(settings.y0)} F${fmt(settings.feed)}`);
    await g('M400');
    save(Z_KEY, null);
    await g('M84 Z');
    if (await ask('Set the drop height', 'Turn the Z screw until the nozzle tip is about 1 mm above the cube.',
      ['Done', 'Cancel']) !== 0) return;
    await g(`G92 Z${fmt(Z_REF)}`);
    await moveZ(Z_REF + Number(settings.safeZ));
    await goToProbeSpot();
    const hits = [];
    for (let i = 0; i < 3; i++) {
      hits.push(await probe(Z_REF + Number(settings.safeZ), Z_REF - 0.8) - Z_REF);
      log(`  try ${i + 1}: switch clicks ${fmt(hits.at(-1))} mm above drop height`);
      await moveZ(Z_REF + Number(settings.safeZ));
    }
    const mean = hits.reduce((a, b) => a + b) / hits.length, spread = Math.max(...hits) - Math.min(...hits);
    settings.probeZ = Math.round(mean * 100) / 100; fillInputs(); readInputs();
    log(`Height switch measured: clicks ${fmt(mean)} mm above drop height (spread ${fmt(spread)} mm).`);
    if (spread > 0.5) log('  spread is over 0.5 mm: check the switch is mounted firmly.');
    showToast('Height switch measured.');
  });
}
async function testProbe() {
  if (!printer.open || !esp.open) { showToast('Connect the printer and the seed controller first.'); return; }
  await manual('probe-test', async () => {
    await g(settings.unitsCommand); await g(settings.absoluteCommand);
    await autoZ();
    const hits = [];
    for (let i = 0; i < 5; i++) {
      hits.push(await probe(travelAbs()) - Z_REF);
      log(`  try ${i + 1}: ${fmt(hits.at(-1))} mm above drop height`);
      await moveZ(travelAbs());
    }
    log(`Height switch spread ${fmt(Math.max(...hits) - Math.min(...hits))} mm.`);
  });
}

async function setupZ(first) {
  if (probeReady()) {
    if (!esp.open) throw new Error('The height switch needs the seed controller.');
    await autoZ();
    return true;
  }
  const z = load(Z_KEY, null);
  if (z !== null) {
    const above = z - dropAbs();
    const choice = await ask('Z height',
      `Last time the nozzle was left ${fmt(above)} mm above the drop height.\n` +
      'Still true? (Z screw not turned, same cubes)', ['Yes, continue', 'No, set by hand', 'Cancel']);
    if (choice === 0) {
      await g(`G92 Z${fmt(z)}`);
      await moveZ(travelAbs()); // lift before homing so nothing drags over the cubes
      await home();
      return true;
    }
    if (choice !== 1) return false;
  }
  if (await ask('Raise the nozzle', 'Raise the nozzle well above the cubes (turn the Z screw), then home X/Y.',
    ['Home X/Y', 'Cancel']) !== 0) return false;
  await home();
  await g(`${settings.moveCommand} X${fmt(first.x)} Y${fmt(first.y)} F${fmt(settings.feed)}`);
  await g('M400');
  save(Z_KEY, null);
  await g('M84 Z'); // release Z so the screw turns by hand
  if (await ask('Set the drop height',
    'Turn the Z screw until the nozzle tip is about 1 mm above the cube.', ['Done', 'Cancel']) !== 0) return false;
  await g(`G92 Z${fmt(dropAbs())}`);
  await moveZ(travelAbs());
  return true;
}

// Returns 'ok', 'skip' or 'stop'.
async function dropSeeds(h) {
  let shaken = false;
  for (let done = 0; done < settings.seedsPerHole;) {
    const reply = await espSend('S');
    if (reply.startsWith('OK')) { done++; log(`  seed ${done} OK`); continue; }
    if (settings.shakes > 0 && !shaken) {
      log('  no seed detected: shaking and trying again');
      await shake('X', h.x, settings.shakes);
      shaken = true;
      continue;
    }
    log('  no seed detected');
    const choice = await ask('No seed detected', 'Check the hopper and the tube.', ['Try again', 'Skip this hole', 'Stop run']);
    if (choice === 1) return 'skip';
    if (choice !== 0) return 'stop';
  }
  if (settings.seedsPerHole > 0 && settings.shakes > 0) await shake('X', h.x, settings.shakes);
  return 'ok';
}

async function startRun() {
  readInputs();
  const holes = activeHoles();
  if (!printer.open || busy || !holes.length || !valid() || (needsEsp() && !esp.open)) return;
  const what = needsEsp() ? `${holes.length} seed placements` : `a movement test over ${holes.length} holes (no seeds, no water)`;
  if (settings.confirmBeforeRun && await ask('Start run',
    `Send ${what}?\nPush the tray against the front stops and check the path is clear.`, ['Start', 'Cancel']) !== 0) return;
  busy = true; stopRequested = false;
  $('stopBtn').hidden = false; $('stopBtn').disabled = false; $('stopBtn').textContent = 'Stop after current hole';
  $('progressWrap').hidden = false; $('progressPct').textContent = '0%'; $('progressBar').style.width = '0%';
  $('runState').classList.add('busy'); $('runState').innerHTML = '<i></i> RUNNING';
  render();
  let sent = 0, stopped = false;
  log(`Run: ${what}`);
  try {
    await g(settings.unitsCommand);
    await g(settings.absoluteCommand);
    $('progressText').textContent = 'Setting up Z…';
    if (!(await setupZ(holes[0]))) { stopped = true; log('Cancelled.'); return; }
    for (const h of holes) {
      if (stopRequested) { stopped = true; break; }
      $('progressText').textContent = `Hole ${sent + 1} of ${holes.length} · row ${h.r + 1}, col ${h.c + 1}`;
      log(`[${sent + 1}/${holes.length}] row ${h.r + 1} col ${h.c + 1}  X${fmt(h.x)} Y${fmt(h.y)}`);
      await g(`${settings.moveCommand} X${fmt(h.x)} Y${fmt(h.y)} F${fmt(settings.feed)}`);
      await g(settings.waitCommand);
      await moveZ(dropAbs());
      await sleep(settings.settleMs);
      const result = await dropSeeds(h);
      if (result === 'stop') { await moveZ(travelAbs()); stopped = true; break; }
      if (result === 'ok') {
        for (const line of lines(expand(settings.dropCommands, h))) await g(line);
        if (settings.waterMs > 0) { await espSend(`P ${Math.round(settings.waterMs)}`); log(`  water ${settings.waterMs} ms`); }
        await sleep(settings.settleMs);
      }
      await moveZ(travelAbs());
      for (const line of lines(expand(settings.afterCommands, h))) await g(line);
      sent++;
      $('progressPct').textContent = `${Math.round(sent / holes.length * 100)}%`;
      $('progressBar').style.width = `${sent / holes.length * 100}%`;
    }
    if (!stopped && settings.bedShakes > 0) { log('Shaking the bed'); await bedShake(holes.at(-1).y); }
    if (!stopped && settings.parkAtEnd) {
      await g(`${settings.moveCommand} X0 Y${fmt(settings.maxY)} F${fmt(settings.feed)}`);
      await g(settings.waitCommand);
    }
    const msg = stopped ? `Stopped after ${sent} holes.` : `Run complete · ${sent} holes.`;
    log(msg); showToast(msg);
    $('progressText').textContent = stopped ? 'Stopped' : 'Placement complete';
  } catch (e) {
    log(`ERROR: ${e.message}`);
    showToast(`Stopped: ${e.message}`);
    $('progressText').textContent = 'Error · see Activity';
  } finally {
    busy = false;
    $('stopBtn').hidden = true;
    $('runState').classList.remove('busy');
    updateConnection();
  }
}

async function manual(label, fn) {
  if (busy) return;
  busy = true; stopRequested = false; render();
  try { await fn(); } catch (e) { log(`ERROR: ${e.message}`); showToast(e.message); }
  finally { busy = false; render(); }
}

// ---------------------------------------------------------------- wiring

document.querySelectorAll('.nav-item').forEach(b => b.addEventListener('click', () => showTab(b.dataset.tab)));
fieldIds.forEach(k => $(k).addEventListener('input', () => { if (['cols', 'rows'].includes(k)) excluded.clear(); render(); }));
$('selectAllBtn').addEventListener('click', () => {
  const skipAll = $('selectAllBtn').textContent === 'Skip all holes';
  excluded.clear();
  if (skipAll) for (let r = 0; r < settings.rows; r++) for (let c = 0; c < settings.cols; c++) excluded.add(`${r},${c}`);
  render();
});
$('resetBtn').addEventListener('click', () => {
  ['cols', 'rows', 'x0', 'y0', 'dx', 'dy', 'safeZ', 'dropZ', 'feed'].forEach(k => settings[k] = defaults[k]);
  excluded.clear(); fillInputs(); render(); showToast('Tray values reset.');
});
$('resetSettingsBtn').addEventListener('click', () => {
  for (const k of keys) settings[k] = defaults[k];
  fillInputs(); render(); showToast('Starter settings restored.');
});
$('saveSettingsBtn').addEventListener('click', () => { readInputs(); render(); showToast('Settings saved on this device.'); });
$('forgetZBtn').addEventListener('click', () => { save(Z_KEY, null); showZ(); showToast('Z forgotten. The next run asks you to set it by hand.'); });
$('copyBtn').addEventListener('click', async () => { await navigator.clipboard.writeText(makeGcode()); showToast('G-code copied to clipboard.'); });
$('downloadBtn').addEventListener('click', () => {
  const blob = new Blob([makeGcode()], {type: 'text/plain'}), a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = 'seedline-planting.gcode'; a.click();
  URL.revokeObjectURL(a.href); showToast('G-code file downloaded.');
});
$('helpBtn').addEventListener('click', () => $('aboutDialog').showModal());
$('closeAbout').addEventListener('click', () => $('aboutDialog').close());
$('aboutDone').addEventListener('click', () => $('aboutDialog').close());
const toggleDevices = () => (printer.open || esp.open) ? disconnectAll() : findDevices();
$('connectBtn').addEventListener('click', toggleDevices);
$('connectSettingsBtn').addEventListener('click', toggleDevices);
$('espConnectBtn').addEventListener('click', addDevice);
$('renameBtn').addEventListener('click', renameEsp);
$('runBtn').addEventListener('click', startRun);
$('stopBtn').addEventListener('click', () => {
  stopRequested = true; $('stopBtn').disabled = true; $('stopBtn').textContent = 'Stopping after current hole…';
});
$('testSeedBtn').addEventListener('click', () => manual('seed', async () => { log('Test: drop one seed'); log(`  ${await espSend('S')}`); }));
$('testWaterBtn').addEventListener('click', () => manual('water', async () => {
  log(`Test: water ${settings.waterMs || 1500} ms`); log(`  ${await espSend(`P ${Math.round(settings.waterMs || 1500)}`)}`);
}));
$('teachProbeBtn').addEventListener('click', teachProbe);
$('testProbeBtn').addEventListener('click', testProbe);
$('forgetBtn').addEventListener('click', async () => {
  if (busy || !unknownPorts.length) return;
  let n = 0;
  for (const port of unknownPorts) {
    try { if (port.forget) { await port.forget(); n++; } } catch (e) { log(`  could not forget a device: ${e.message}`); }
  }
  unknownPorts = [];
  log(n ? `Forgot ${n} device(s). They are no longer checked; use "Add USB device" to allow one again.`
        : 'This Chrome version cannot forget devices. Update Chrome, or ignore them.');
  render();
});
$('testBedBtn').addEventListener('click', () => manual('bed', async () => {
  const y = Number(settings.y0) + (settings.rows - 1) * Number(settings.dy);
  log(`Test: bed shake (${settings.bedShakes}× ±${settings.bedShakeMm} mm at ${settings.bedShakeAccel} mm/s²). Homing X/Y first.`);
  await g(settings.unitsCommand); await home();
  await g(`${settings.moveCommand} X0 Y${fmt(y)} F${fmt(settings.feed)}`); await g('M400');
  await bedShake(y);
  await g(`${settings.moveCommand} X0 Y${fmt(settings.maxY)} F${fmt(settings.feed)}`); await g('M400');
  log('  done; printer acceleration restored');
}));
$('testShakeBtn').addEventListener('click', () => manual('shake', async () => {
  log('Test: shake the head (relative X moves)');
  const n = Math.max(1, settings.shakes), mm = Number(settings.shakeMm), f = Number(settings.shakeFeed);
  await g('G91');
  try { for (let i = 0; i < n; i++) { await g(`G0 X${fmt(mm)} F${f}`); await g(`G0 X${fmt(-2 * mm)} F${f}`); await g(`G0 X${fmt(mm)} F${f}`); } }
  finally { await g('G90'); }
  await g('M400');
  log('  done');
}));
if ('serial' in navigator) {
  navigator.serial.addEventListener('disconnect', async e => {
    for (const link of [printer, esp])
      if (link.port === e.target) { stopRequested = true; await link.disconnect(); log(`${link.name} unplugged.`); }
    updateConnection();
  });
  // A device plugged in again: connect it without asking.
  navigator.serial.addEventListener('connect', () => { if (!busy) setTimeout(findDevices, 1500); });
}

fillInputs();
updateConnection();
log('Ready.');
if ('serial' in navigator) findDevices(); // ports allowed before connect by themselves
