#!/usr/bin/env node
import blessed from 'blessed';
import { chromium } from 'playwright';
import { existsSync, realpathSync } from 'node:fs';
import { constants, copyFile, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join, parse, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { isDeepStrictEqual, parseArgs, stripVTControlCharacters } from 'node:util';
import { TerminalEditor } from './editor.mjs';

const configDir = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'strudel.cc');
const settingsPath = join(configDir, 'settings.json');

const fields = [
  ['output', 'Audio output device', 'default'],
  ['audioEngineTarget', 'Audio engine target', 'webaudio', ['webaudio', 'osc']],
  ['maxPolyphony', 'Maximum polyphony', 128],
  ['multiChannelOrbits', 'Multi Channel Orbits', false],
  ['prebake', 'Prebake file', ''],
  ['patternAutoStart', 'Auto-start opened patterns', false],
  ['lineNumbers', 'Display line numbers', false],
  ['closeBrackets', 'Auto close brackets', false],
  ['tabIndent', 'Tab indentation', true],
  ['wrap', 'Wrap long lines', false],
  ['highlight', 'Highlight active line', false],
  ['matching', 'Report matching brackets', false],
  ['complete', 'Tab completes function names', true],
  ['logRows', 'Log height (rows)', 5],
  ['analysisHz', 'Analysis updates per second (0–20)', 4],
  ['zen', 'Zen mode (hide log and hints)', false],
];

const defaults = Object.fromEntries(fields.map(([key, , value]) => [key, value]));

function minimumFor(key) {
  return key === 'logRows' || key === 'analysisHz' ? 0 : 1;
}

function maximumFor(key) {
  return key === 'analysisHz' ? 20 : Number.MAX_SAFE_INTEGER;
}

function validate(input) {
  const settings = {};
  for (const [key, label, fallback, options] of fields) {
    let value = input[key] ?? fallback;
    if (typeof fallback === 'number') {
      if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
      if (value > maximumFor(key)) throw new Error(`${label} cannot exceed ${maximumFor(key)}.`);
      const minimum = minimumFor(key);
      if (!Number.isSafeInteger(value) || value < minimum) {
        throw new Error(`${label} must be a whole number of at least ${minimum}.`);
      }
    }
    if (typeof value !== typeof fallback || (options && !options.includes(value))) {
      throw new Error(`Invalid value for ${label}`);
    }
    settings[key] = value;
  }
  if (!settings.output || settings.output === 'pulse:') throw new Error('Invalid audio output.');
  if (settings.prebake) {
    const file = settings.prebake;
    settings.prebake = file.startsWith('~/') ? join(homedir(), file.slice(2)) : resolve(file);
  }
  return settings;
}

async function loadSettings() {
  try {
    return validate(JSON.parse(await readFile(settingsPath, 'utf8')));
  } catch (err) {
    if (err.code === 'ENOENT') return { ...defaults };
    throw new Error(`Cannot read ${settingsPath}. ${err.message}`);
  }
}

async function saveSettings(settings) {
  await mkdir(configDir, { recursive: true });
  const temporary = settingsPath + '.' + process.pid;
  await writeFile(temporary, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
  await rename(temporary, settingsPath);
}

async function liveSettings({ audioEngineTarget, maxPolyphony, multiChannelOrbits, prebake }) {
  const values = { audioEngineTarget, maxPolyphony, multiChannelOrbits };
  if (prebake) values.prebakeScript = await readFile(prebake, 'utf8');
  return values;
}

// Strudel reads its persistent map during startup, before the editor mounts.
async function configurePage(page, values) {
  await page.addInitScript(settings => {
    if (window !== window.top || location.origin !== 'https://strudel.cc') return;
    for (const [key, value] of Object.entries(settings)) {
      localStorage.setItem('strudel-settings' + key, String(value));
    }
  }, values);
}

function outputLabel(id) {
  if (id === 'default') return 'System default';
  if (id === 'null') return 'null (discard audio)';
  return id;
}

function audioOutputs() {
  const outputs = [{ id: 'default', label: outputLabel('default') }];
  if (process.platform !== 'linux') return outputs;
  const options = { encoding: 'utf8', timeout: 2000 };
  const pulse = spawnSync('pactl', ['list', 'short', 'sinks'], options);
  if (pulse.status === 0) {
    for (const line of pulse.stdout.split('\n')) {
      const name = line.split('\t')[1];
      if (name) outputs.push({ id: 'pulse:' + name, label: name });
    }
  } else {
    const alsa = spawnSync('aplay', ['-L'], options);
    for (const line of (alsa.stdout ?? '').split('\n')) {
      if (!/^\S/.test(line) || line === 'default') continue;
      outputs.push({ id: line, label: outputLabel(line) });
    }
  }
  return outputs;
}

const origin = 'https://strudel.cc';
const timeout = 8000;
const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
const patternFeeds = ['Featured', 'Latest', 'Examples', 'Local'];

async function saveNewFile(path, create) {
  const { dir, name, ext } = parse(path);
  for (let copy = 1; ; copy++) {
    const candidate = copy === 1 ? path : join(dir, `${name}-${copy}${ext}`);
    try {
      await create(candidate);
      return candidate;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
}

function shortcutLine(width, controlTarget) {
  let tools = 'F1 help F2 sounds' + (controlTarget ? ` F4 ${controlTarget}` : '');
  let patterns = 'F5 play F6 stop F7 patterns F8 WAV';
  let settings = 'F10 Settings';
  const remaining = () => width - tools.length - patterns.length - settings.length;
  if (remaining() < 4) patterns = patterns.replace('patterns', 'pick');
  if (remaining() < 4) tools = tools.replace('controls', 'ctrls');
  const extras = ' ^S save ^C quit';
  if (remaining() >= extras.length + 4) settings += extras;
  const space = Math.max(2, remaining());
  return tools + ' '.repeat(Math.floor(space / 2)) + patterns + ' '.repeat(Math.ceil(space / 2)) + settings;
}

function controlStrip(values, selected, width) {
  let strip = '', valueStart = 0, labelEnd = 0;
  for (const [i, value] of values.entries()) {
    if (i) strip += '   ';
    const label = `${i + 1}: ${value}`;
    strip += i === selected ? `[${label}]` : label;
    if (i === selected) {
      labelEnd = strip.length;
      valueStart = labelEnd - value.length - 1;
    }
  }
  const left = clamp(labelEnd - width, 0, valueStart);
  return { text: strip.slice(left, left + width), cursorX: valueStart - left };
}

function formatAnalysis(readings) {
  // Reserve space for -100.0 as well as silence and positive readings.
  const db = value => (value ? (20 * Math.log10(value)).toFixed(1) : '-inf').padStart(6);
  let idWidth = 8;
  for (const { id } of readings) idWidth = Math.max(idWidth, id.length);
  return readings.map(({ id, peak, rms, max }) => {
    const label = id.replace(/[\x00-\x1f\x7f-\x9f]/g, '').padEnd(idWidth);
    return `${label}  Peak ${db(peak)}  RMS ${db(rms)}  Max ${db(max)} dBFS${max >= 1 ? ' OVER' : ''}`;
  });
}

async function replaceCode(page, source) {
  await page.locator('.cm-content').first().click();
  await page.keyboard.press('Control+a');
  if (source) await page.keyboard.insertText(source);
  else await page.keyboard.press('Backspace');
}

// Export stops the web REPL's scheduler, so render in a separate browser context.
async function renderWav(page, source, settings, prebakeScript) {
  if (prebakeScript !== undefined) await configurePage(page, { prebakeScript });
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await replaceCode(page, source);
  await page.getByRole('button', { name: 'export', exact: true }).click();
  const [, start, end, rate, voices, orbits] = settings;
  for (const [index, value] of [start, end, rate, voices].entries()) {
    await page.getByRole('spinbutton').nth(index).fill(value);
  }
  await page.getByRole('checkbox', { name: 'Multi Channel Orbits' }).setChecked(orbits === 'On');
  const error = page.locator('astro-island[component-export="Repl"] > div > div.text-background.bg-foreground.w-full');
  const renderTimeout = { timeout: 300_000 };
  const [download] = await Promise.all([
    Promise.race([
      page.waitForEvent('download', renderTimeout),
      page.waitForEvent('pageerror', renderTimeout).then(err => { throw err; }),
      error.waitFor(renderTimeout).then(async () => { throw new Error(await error.innerText()); }),
    ]),
    page.getByRole('button', { name: 'Export to WAV' }).click(),
  ]);
  const file = await download.path();
  if (await error.isVisible()) throw new Error(await error.innerText());
  return file;
}

async function connectStrudel(browser, config, { onLog, onAnalysis, analysisHz }) {
  const page = await browser.newPage();
  await configurePage(page, config);
  await page.exposeFunction('tuiAppendLog', onLog);
  await page.addInitScript(() => {
    document.addEventListener('strudel.log', ({ detail }) => {
      void window.tuiAppendLog(String(detail.message));
    });
  });
  await page.goto(origin, { waitUntil: 'domcontentloaded' });

  const cm = page.locator('.cm-content').first();
  const sliders = cm.locator('input[type=range]');
  const soundsTab = page.locator('#sounds-tab');
  const soundRows = soundsTab.locator('span.cursor-pointer');
  await cm.waitFor();
  page.setDefaultTimeout(3000);

  let setRate;
  if (config.audioEngineTarget === 'webaudio') {
    await page.exposeFunction('tuiAnalysis', readings => onAnalysis(browser, readings));
    setRate = await page.evaluateHandle(rate => {
      let pattern, cycle, hadReadings = false;
      const meters = new Map();
      let progress = 0;

      function sample() {
        const current = window.getIsStarted?.() && window.getPattern?.();
        if (pattern !== current) {
          pattern = current;
          cycle = undefined;
          meters.clear();
        }
        if (!pattern || typeof window.getAnalyzerData !== 'function') return;

        // SuperDough retains analyser IDs across evaluations. Discover IDs from
        // the playing pattern, keeping them through rests until it changes.
        if (window.analysers && !Object.keys(window.analysers).length) return;
        const now = Math.floor(window.getTime());
        if (now !== cycle) {
          cycle = now;
          for (const event of pattern.queryArc(now, now + 1)) {
            const id = event.value?.analyze;
            if (id && !meters.has(String(id))) {
              meters.set(String(id), { peak: 0, max: 0, power: 0, count: 0 });
            }
          }
        }
        for (const [id, meter] of meters) {
          const samples = window.getAnalyzerData('time', id);
          if (!samples) continue;
          let peak = meter.peak, power = meter.power;
          for (let i = 0; i < samples.length; i++) {
            const value = samples[i];
            peak = Math.max(peak, Math.abs(value));
            power += value * value;
          }
          meter.peak = peak;
          meter.power = power;
          meter.count += samples.length;
        }
      }

      // Sample at 20 Hz even at lower display rates to catch short peaks.
      setInterval(() => {
        if (!rate) return;
        try {
          sample();
        } catch {
          // Metering is optional. A failed pattern query must not stop playback.
          meters.clear();
        }
        progress += rate;
        if (progress < 20) return;
        progress -= 20;
        const readings = [];
        for (const [id, meter] of meters) {
          if (!meter.count) continue;
          meter.max = Math.max(meter.max, meter.peak);
          const rms = Math.sqrt(meter.power / meter.count);
          readings.push({ id, peak: meter.peak, rms, max: meter.max });
          meter.peak = meter.power = meter.count = 0;
        }
        if (readings.length || hadReadings) void window.tuiAnalysis(readings);
        hadReadings = readings.length > 0;
      }, 50);

      return next => {
        rate = next;
        progress = 0;
        if (!rate) {
          meters.clear();
          cycle = undefined;
          hadReadings = false;
          return window.tuiAnalysis([]);
        }
      };
    }, analysisHz);
  }

  return {
    setAnalysisRate(rate) {
      return setRate?.evaluate((update, hz) => update(hz), rate);
    },

    async play(source) {
      await replaceCode(page, source);
      await page.keyboard.press('Control+Enter');
    },

    async stop() {
      const button = page.getByRole('button', { name: 'stop', exact: true });
      if (!await button.isVisible()) return false;
      await button.click();
      await button.waitFor({ state: 'hidden' });
      return true;
    },

    values() {
      return sliders.evaluateAll(inputs => inputs.map(input => input.value));
    },

    async nudge(index, key) {
      if (index < await sliders.count()) await sliders.nth(index).press(key);
    },

    async soundCatalog() {
      if (!await soundsTab.isVisible()) {
        await page.getByRole('button', { name: 'sounds', exact: true }).click();
      }
      const previews = new Map();
      const bankBySound = new Map();
      for (const category of ['samples', 'drums', 'synths', 'wavetables', 'user']) {
        await soundsTab.locator(`button#${category}`).click();
        for (const text of await soundRows.allTextContents()) {
          const label = text.trim();
          const name = label.replace(/\(\d+\)$/, '');
          if (!name || /[\x00-\x1f\x7f]/.test(name)) continue;
          previews.set(name, { category, label });
          const separator = name.lastIndexOf('_');
          if (category === 'drums' && separator > 0) bankBySound.set(name, name.slice(0, separator));
        }
      }
      const byName = (a, b) => a.localeCompare(b);
      const banks = new Set(bankBySound.values());
      return { sounds: [...previews.keys()].sort(byName), banks: [...banks].sort(byName), bankBySound, previews };
    },

    async previewSound({ category, label }) {
      await soundsTab.locator(`button#${category}`).click();
      const row = soundRows.and(soundsTab.getByText(label, { exact: true }));
      await row.click({ delay: 350 });
    },

    async watchError(onChange) {
      await page.exposeFunction('tuiSetEvalError', onChange);
      await page.locator('astro-island[component-export="Repl"]').evaluate(island => {
        const selector = ':scope > div > div.text-background.bg-foreground.w-full';
        let previous;
        function sync() {
          const banner = island.querySelector(selector);
          const message = banner?.getClientRects().length ? banner.innerText.trim() : '';
          if (message === previous) return;
          previous = message;
          void window.tuiSetEvalError(message);
        }
        new MutationObserver(sync).observe(island, {
          subtree: true, childList: true, characterData: true,
          attributes: true, attributeFilter: ['class', 'style', 'hidden'],
        });
        sync();
      });
    },
  };
}

function patternEntry(code, fallback) {
  const comments = [...code.matchAll(/^[\t ]*\/\/([^\r\n]*)|\/\*([\s\S]*?)\*\//gm)]
    .map(match => match[1] ?? match[2]).join('\n');
  const tag = name => comments.match(new RegExp(`@${name}[\\t ]+([^\\r\\n]*?)(?=\\s+@[a-z]+\\s|$)`, 'im'))?.[1];
  const printable = text => text.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim();
  const title = printable(tag('title') ?? code.match(/^\s*\/\/\s*"([^"\r\n]+)"/)?.[1] ?? '') || fallback;
  const author = printable(tag('by') ?? '');
  return { title, author, code, search: `${title} ${author} ${tag('tag') ?? ''}`.toLowerCase() };
}

function bakeryPage(rows, pageSize) {
  if (!Array.isArray(rows)) throw new Error('Unexpected Community Bakery response.');
  const entries = rows.slice(0, pageSize)
    .filter(row => typeof row?.code === 'string' && row.code.trim())
    .map(row => patternEntry(row.code, `Pattern ${row.id}`));
  return { entries, hasNext: rows.length > pageSize };
}

async function withPage(context, read) {
  const page = await context.newPage();
  try {
    return await read(page);
  } finally {
    await page.close();
  }
}

async function readBakery(page) {
  const listen = filter => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.protocol === 'https:' && url.pathname === '/rest/v1/code_v1'
      && response.request().method() === 'GET' && url.searchParams.get(filter) === 'eq.true';
  }, { timeout });
  const [featured, latest] = await Promise.all([
    listen('featured'), listen('public'),
    page.goto(`${origin}/bakery/`, { waitUntil: 'domcontentloaded', timeout }),
  ]);
  async function feed(response) {
    if (!response.ok()) throw new Error(`Community Bakery returned HTTP ${response.status()}.`);
    const url = new URL(response.url());
    const pageSize = Number(url.searchParams.get('limit')) - 1;
    if (!Number.isInteger(pageSize) || pageSize < 1) throw new Error('Unexpected Community Bakery page size.');
    const headers = Object.fromEntries(Object.entries(await response.request().allHeaders())
      .filter(([name]) => ['apikey', 'authorization', 'accept-profile'].includes(name)));
    return { url, pageSize, headers, first: bakeryPage(await response.json(), pageSize) };
  }
  return { featured: await feed(featured), latest: await feed(latest) };
}

async function readReference(page) {
  const response = await page.goto(`${origin}/reference`, { waitUntil: 'domcontentloaded', timeout });
  if (!response?.ok()) throw new Error('Could not load Strudel reference.');
  const entries = await page.locator('h2[id]').evaluateAll(headings => headings.map(heading => {
    const clean = text => text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ' ').trim();
    const name = clean(heading.innerText);
    const names = [name], parts = [name];
    for (let node = heading.nextElementSibling; node && node.tagName !== 'H2'; node = node.nextElementSibling) {
      const text = clean(node.innerText);
      if (!text) continue;
      if (text.startsWith('Synonyms:')) names.push(...text.slice(9).trim().split(/,\s*/));
      if (node.querySelector('pre') && parts.at(-1) !== 'Examples') parts.push('Examples');
      parts.push(text);
    }
    return { names, text: parts.join('\n') };
  }));
  if (!entries.length) throw new Error('Empty Strudel reference.');
  return entries;
}

function referenceLines(text, width) {
  const rows = [];
  for (let line of text.split('\n')) {
    while (line.length > width) {
      const space = line.lastIndexOf(' ', width);
      const end = space > 0 ? space : width;
      rows.push(line.slice(0, end));
      line = line.slice(end).trimStart();
    }
    rows.push(line);
  }
  return rows;
}

async function readExamples(page) {
  const response = await page.goto(`${origin}/examples/`, { waitUntil: 'domcontentloaded', timeout });
  if (!response?.ok()) throw new Error('Could not load Strudel examples.');
  const links = await page.locator('a[href]').evaluateAll(anchors => anchors.map(anchor => ({
    href: anchor.href, title: anchor.textContent.trim(),
  })));
  const entries = [];
  for (const { href, title } of links) {
    const url = new URL(href);
    if (url.origin !== origin || url.pathname !== '/' || !url.hash) continue;
    let encoded;
    try {
      encoded = decodeURIComponent(url.hash.slice(1));
    } catch {
      continue;
    }
    if (!/^[\w+/=-]+$/.test(encoded)) continue;
    const code = Buffer.from(encoded, 'base64').toString('utf8');
    if (code.trim()) entries.push(patternEntry(code, title));
  }
  return entries;
}

async function localPatterns(directory) {
  const files = await readdir(directory, { withFileTypes: true });
  const entries = files
    .filter(file => file.isFile() && file.name.endsWith('.strudel'))
    .map(({ name }) => ({
      title: name.replace(/[\x00-\x1f\x7f-\x9f]/g, ' '),
      search: name.toLowerCase(),
      path: join(directory, name),
    }))
    .sort((a, b) => a.title.localeCompare(b.title));
  return { entries, hasNext: false };
}

function webPatterns(context) {
  const examplesPerPage = 20;
  let bakery, examples;
  return async (view, index) => {
    if (view === 'examples') {
      examples ??= withPage(context, readExamples);
      const entries = await examples;
      const start = index * examplesPerPage;
      const end = start + examplesPerPage;
      return { entries: entries.slice(start, end), hasNext: end < entries.length };
    }

    bakery ??= withPage(context, readBakery);
    const { url, pageSize, headers, first } = (await bakery)[view];
    if (index === 0) return first;
    const next = new URL(url);
    next.searchParams.set('offset', String(index * pageSize));
    const response = await context.request.get(next.href, { headers, timeout, maxRedirects: 0 });
    try {
      if (!response.ok()) throw new Error(`Community Bakery returned HTTP ${response.status()}.`);
      return bakeryPage(await response.json(), pageSize);
    } finally {
      await response.dispose();
    }
  };
}

async function launchBrowser(device) {
  const options = {
    ignoreDefaultArgs: ['--mute-audio'],
    args: ['--autoplay-policy=no-user-gesture-required'],
  };
  if (device.startsWith('pulse:')) {
    options.env = { ...process.env, PULSE_SINK: device.slice(6) };
  } else if (device !== 'default') {
    options.args.push(`--alsa-output-device=${device}`);
  }

  try {
    return await chromium.launch(options);
  } catch (err) {
    if (!err.message?.includes("Executable doesn't exist at")) throw err;
  }

  console.error('Downloading Chromium for Strudel. This may take a minute…');
  const require = createRequire(import.meta.url);
  const manifest = require.resolve('playwright/package.json');
  const cli = join(dirname(manifest), require(manifest).bin.playwright);
  const result = spawnSync(process.execPath, [cli, 'install', 'chromium'], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error('Chromium installation failed. See the installer output above.');
  }
  return chromium.launch(options);
}

async function main() {
  const { values: args, positionals } = parseArgs({
    allowPositionals: true,
    options: { output: { type: 'string' }, 'list-outputs': { type: 'boolean' } },
  });
  if (args['list-outputs']) {
    for (const { id } of audioOutputs()) console.log(id);
    return;
  }

  let settings = await loadSettings();
  let output = args.output ?? process.env.STRUDEL_OUTPUT ?? settings.output;
  if (!output || output === 'pulse:' || (output !== 'default' && process.platform !== 'linux')) {
    console.error('Choose a Linux audio output from --list-outputs or use --output default.');
    process.exit(1);
  }
  const [file = 'live.strudel'] = positionals;

  let initial;
  try {
    initial = await readFile(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    initial = 's("bd sd").gain(slider(0.5, 0, 1, 0.01))';
  }

  let live, startupWarning;
  try {
    live = await liveSettings(settings);
  } catch {
    startupWarning = 'Prebake unavailable. Check the file in F10 Settings.';
    live = await liveSettings({ ...settings, prebake: '' });
  }
  let browser = await launchBrowser(output);

  let screen, editor;
  const logLines = [];
  const maxLogLines = 500;
  let logTop = null;

  try {
    function appendLog(message) {
      const newLines = stripVTControlCharacters(message).split(/\r\n?|\n/).slice(-maxLogLines);
      for (const line of newLines) {
        logLines.push(line.replace(/\t/g, '  ').replace(/[\x00-\x1f\x7f-\x9f]/g, ''));
      }
      const excess = logLines.length - maxLogLines;
      if (excess > 0) {
        logLines.splice(0, excess);
        if (logTop !== null) logTop = Math.max(0, logTop - excess);
      }
      screen?.render();
    }
    let strudel = await connectStrudel(browser, live, {
      onLog: appendLog, onAnalysis: updateAnalysis, analysisHz: settings.analysisHz,
    });
    let patternContext = await browser.newContext();
    screen = blessed.screen({
      smartCSR: true, dockBorders: true, ignoreDockContrast: true, title: 'Strudel',
    });

    const footerRows = 2;
    const controlRows = 3;
    const minEditorRows = 5;

    // Draw horizontal rules in padding so side borders don't consume columns.
    function createPane(label, options) {
      const pane = blessed.box({
        parent: screen, left: 0, right: 0, bottom: footerRows, wrap: false,
        padding: { top: 1, bottom: 1 }, ...options,
      });
      for (const edge of ['top', 'bottom']) {
        blessed.box({
          parent: pane, height: 1, ch: '─', [edge]: -1, left: 0, right: 0,
          style: { fg: () => screen.focused === pane ? 'cyan' : 'default' },
        });
      }
      pane.setLabel(label);
      return pane;
    }

    const editorPane = createPane(` ${file} `, { top: 0 });
    editor = new TerminalEditor(editorPane, {
      text: initial,
      settings,
      onComplete: prefix => void openHelp(prefix),
    });
    let draft = { path: file, savedSource: editor.getText() };

    const controls = createPane(' Live controls ', { height: controlRows, keys: true, hidden: true });
    const analysis = createPane(' Analysis ', { hidden: true });
    const log = createPane(' Strudel log | PgUp/PgDn ', { height: settings.logRows + 2 });

    function createPicker(toggleKey, cancel) {
      const box = blessed.box({
        parent: screen, top: 0, left: 0, right: 0, bottom: footerRows,
        border: 'line', hidden: true,
      });
      const filter = blessed.box({
        parent: box, top: 0, left: 0, right: 0, height: 1, wrap: false,
      });
      const list = blessed.list({
        parent: box, top: 1, left: 0, right: 0, bottom: 0, keys: true,
        style: { selected: { inverse: true } },
      });
      const picker = {
        box, list,
        open(state, label) {
          picker.menu = { previousFocus: screen.focused, ...state };
          if (label) box.setLabel(label);
          box.show();
          list.focus();
          return picker.menu;
        },
        show(prompt, rows, index = 0) {
          filter.setText(prompt);
          list.setItems(rows);
          list.select(index);
          screen.render();
        },
        close(pane = picker.menu.previousFocus) {
          picker.menu = undefined;
          box.hide();
          (pane.hidden ? editorPane : pane).focus();
          screen.render();
        },
      };
      const dismiss = cancel ?? (() => picker.close());
      list.on('cancel', dismiss);
      if (toggleKey) list.key(toggleKey, dismiss);
      return picker;
    }

    const prefs = createPicker('f10', closeSettings);
    const outputs = createPicker();
    const help = createPicker('f1');
    const sounds = createPicker('f2');
    const patterns = createPicker('f7', cancelPatternPicker);
    const exportBox = blessed.box({
      parent: screen, top: 0, left: 0, right: 0, bottom: footerRows,
      label: ' Export to WAV ', border: 'line', hidden: true, wrap: false, keys: true,
    });
    const status = blessed.box({ parent: screen, bottom: 1, height: 1 });
    const footer = blessed.box({
      parent: screen, bottom: 0, height: 1, style: { inverse: true },
    });

    let analysisLines = [];
    function updateAnalysis(source, readings) {
      if (source !== browser || quitting || !playing || !Array.isArray(readings)) return;
      const lines = formatAnalysis(readings);
      if (lines.length === analysisLines.length && lines.every((line, i) => line === analysisLines[i])) return;
      analysisLines = lines;
      screen.render();
    }

    let visibleLogRows = 0;
    let playing = false;
    let values = [], selected = 0, controlCursorX = 0;
    let lastStatus = startupWarning ?? 'Editing draft.', evalError = '';
    let reference, referenceRequest, exportMenu;
    const fieldLabels = ['File', 'Start cycle', 'End cycle', 'Sample rate', 'Maximum polyphony', 'Multi Channel Orbits'];

    screen.on('prerender', () => {
      const liveRows = controls.hidden ? 0 : controlRows - 1;
      const logBorderRows = log.iheight - 1;
      const space = screen.height - footerRows - liveRows - minEditorRows;
      const count = clamp(space - 1, 0, analysisLines.length);
      const analysisRows = count ? count + 1 : 0;
      const available = space - analysisRows - logBorderRows;
      visibleLogRows = settings.zen ? 0 : clamp(available, 0, settings.logRows);
      const logSpace = visibleLogRows ? visibleLogRows + logBorderRows : 0;
      analysis.bottom = footerRows + logSpace;
      if (count) {
        analysis.height = count + analysis.iheight;
        const text = analysisLines.slice(0, count).join('\n');
        if (analysis.content !== text) analysis.setText(text);
        analysis.show();
      } else {
        analysis.hide();
      }
      controls.bottom = analysis.bottom + analysisRows;
      editorPane.bottom = controls.bottom + liveRows;

      if (visibleLogRows) {
        log.show();
        log.height = visibleLogRows + log.iheight;
        const latest = Math.max(0, logLines.length - visibleLogRows);
        if (logTop !== null && logTop >= latest) logTop = null;
        const start = logTop ?? latest;
        const text = logLines.slice(start, start + visibleLogRows).join('\n');
        if (log.content !== text) log.setText(text);
      } else {
        log.hide();
      }

      editor.paint();

      if (!controls.hidden) {
        const width = Math.max(1, controls.width - controls.iwidth);
        const strip = controlStrip(values, selected, width);
        controlCursorX = strip.cursorX;
        if (controls.getContent() !== strip.text) controls.setContent(strip.text);
      }
      if (exportMenu) {
        const { fields, index, cursor } = exportMenu;
        exportBox.setText(fields.map((value, i) => {
          const label = `${fieldLabels[i]}: `;
          const width = Math.max(1, exportBox.width - exportBox.iwidth - label.length);
          const left = Math.max(0, (i === index ? cursor : value.length) - width + 1);
          if (i === index) exportMenu.x = label.length + cursor - left;
          return label + value.slice(left);
        }).join('\n'));
      }
      status.setText(exportMenu?.message || evalError || lastStatus);
      status.style.fg = !exportMenu && evalError ? 'red' : 'white';
      footer.setContent(shortcuts());
    });

    function shortcuts() {
      if (outputs.menu) return ' ↑/↓ select | Enter choose | Esc back to Settings';
      if (prefs.menu) return prefs.list.selected === 0
        ? ' Space devices | ←/→ change | ↑/↓ field | Enter save | Esc cancel'
        : ' ↑/↓ field | ←/→ or Space change | Type value | Enter save | Esc cancel';
      if (sounds.menu) {
        const preview = sounds.menu.view === 'sounds' ? ' | Space preview' : '';
        return ` Tab view | Type to filter | ↑/↓${preview} | Enter insert | F6 stop | Esc`;
      }
      if (patterns.menu) {
        const { busy, replacement, feed } = patterns.menu;
        if (busy) return ' F6 stop';
        if (replacement) return ' ↑/↓ select | Enter confirm | F6 stop | Esc';
        const paging = patternFeeds[feed] === 'Local' ? '' : ' | PgUp/PgDn page';
        return ` Tab feed | Type to filter | ↑/↓${paging} | Enter open | F6 stop | Esc`;
      }
      if (help.menu?.prefix) return ' Type to filter | ↑/↓ select | Enter complete | Esc cancel';
      if (help.menu) return help.menu.entry
        ? ' ↑/↓ line | PgUp/PgDn page | Tab index | F6 stop | Esc close'
        : ' Type to filter | ↑/↓ select | Enter read | F6 stop | Esc close';
      if (exportMenu?.saving) return ' Saving WAV | F6 stop playback';
      if (exportMenu) return exportMenu.busy
        ? ' Esc cancel | F6 stop playback'
        : ' Tab or ↑/↓ field | Type to replace | Space toggle | Enter export | Esc cancel';
      if (settings.zen) return '';
      const hint = screen.focused === editorPane && (editor.markHint() || editor.matchingHint());
      const target = screen.focused === controls ? 'editor' : 'controls';
      return hint || shortcutLine(screen.width, controls.hidden ? null : target);
    }

    screen.on('render', () => {
      let target = screen.focused;
      if (target === editorPane) return editor.placeCursor();

      let x = 0, y = 0;
      if (target === controls && !controls.hidden) {
        x = controlCursorX;
      } else if (target === exportBox && exportMenu) {
        x = exportMenu.x;
        y = exportMenu.index;
      } else if (target?.type === 'list') {
        const empty = (target === sounds.list && !sounds.menu?.matches?.length)
          || (target === patterns.list && !patterns.menu?.replacement && !patterns.menu?.matches?.length);
        target = empty ? null : target.getItem(target.selected);
      } else {
        target = null;
      }
      if (!target?.lpos) {
        screen.program.hideCursor();
        return;
      }
      screen.program.cup(target.lpos.yi + target.itop + y, target.lpos.xi + target.ileft + x);
      screen.program.showCursor();
    });

    function report(message) {
      lastStatus = message;
      screen.render();
    }

    function onEvalError(message) {
      evalError = message;
      screen.render();
    }
    await strudel.watchError(onEvalError);

    async function refreshControls(index = selected) {
      if (!playing) analysisLines = [];
      values = playing ? await strudel.values() : [];
      if (values.length) {
        selected = clamp(index, 0, values.length - 1);
        controls.show();
      } else {
        selected = 0;
        if (screen.focused === controls) {
          editorPane.focus();
          lastStatus = 'Editing draft.';
        }
        controls.hide();
      }
      screen.render();
    }

    // Serialize browser actions. Callers capture the draft before queueing.
    let pending = Promise.resolve();
    let quitting = false;
    function run(action) {
      if (quitting) return;
      pending = pending.then(action).catch(err => report(String(err.message ?? err).split('\n')[0]));
    }

    async function saveDraft(target, source) {
      if (target.newFile) {
        target.path = await saveNewFile(target.path, path => writeFile(path, source, { flag: 'wx' }));
        target.newFile = false;
        if (draft === target) editorPane.setLabel(` ${target.path} `);
      } else {
        await writeFile(target.path, source, 'utf8');
      }
      target.savedSource = source;
      report(`Saved ${target.path}`);
    }

    async function restartRepl(device, config, persist) {
      const next = await launchBrowser(device);
      try {
        const repl = await connectStrudel(next, config, {
          onLog: appendLog, onAnalysis: updateAnalysis, analysisHz: persist.analysisHz,
        });
        const context = await next.newContext();
        await repl.watchError(message => {
          if (browser === next) onEvalError(message);
        });
        await saveSettings(persist);
        const previous = browser;
        browser = next;
        strudel = repl;
        patternContext = context;
        output = device;
        live = config;
        evalError = '';
        playing = false;
        await refreshControls();
        await previous.close();
      } catch (err) {
        if (browser !== next) await next.close();
        throw err;
      }
    }

    function showSettings(message = 'Audio or prebake changes stop playback and reset live controls.') {
      const rows = fields.map(([key, label]) => {
        const value = prefs.menu.values[key];
        if (key === 'output') return label + ': ' + outputLabel(prefs.menu.device);
        const display = typeof value === 'boolean' ? (value ? 'On' : 'Off') : value;
        const text = String(key === 'prebake' && !display ? 'Strudel default' : display);
        const width = Math.max(1, prefs.list.width - label.length - 3);
        return label + ': ' + (text.length > width ? '…' + text.slice(-width) : text);
      });
      rows.push('Restore defaults (Space, then Enter to save)');
      prefs.show(message, rows, prefs.list.selected);
    }

    function openSettings() {
      prefs.open({ values: { ...settings }, device: output }, ' Settings ');
      prefs.list.select(0);
      showSettings();
    }

    function closeSettings() {
      if (!prefs.menu.busy) prefs.close();
    }

    prefs.list.key(['tab', 'S-tab'], (_, key) => {
      const count = prefs.list.items.length;
      prefs.list.select((prefs.list.selected + (key.shift ? -1 : 1) + count) % count);
      screen.render();
    });
    prefs.list.on('select item', () => {
      if (prefs.menu) prefs.menu.editing = undefined;
    });
    prefs.list.on('keypress', (ch, key) => {
      const { menu } = prefs;
      if (!menu || menu.busy || key.ctrl || key.meta) return;
      const field = fields[prefs.list.selected];
      if (!field) {
        if (key.name === 'space') {
          menu.values = { ...defaults };
          menu.device = defaults.output;
          showSettings('Defaults staged. Enter saves, Esc cancels.');
        }
        return;
      }
      const [id, , fallback, choices] = field;
      const value = menu.values[id];
      const step = key.name === 'left' ? -1 : 1;
      const adjust = ['left', 'right', 'space'].includes(key.name);
      if (id === 'output') {
        if (key.name === 'space') return openOutputs();
        if (!adjust) return;
        const devices = menu.devices ??= availableOutputs();
        const index = devices.findIndex(device => device.id === menu.device);
        chooseOutput(devices[(index + step + devices.length) % devices.length]);
        return;
      }
      if (choices && adjust) {
        menu.values[id] = choices[(choices.indexOf(value) + step + choices.length) % choices.length];
      } else if (typeof fallback === 'boolean' && adjust) {
        menu.values[id] = !value;
      } else if (typeof fallback === 'number' && adjust) {
        menu.values[id] = clamp(Number(value) + step, minimumFor(id), maximumFor(id));
      } else if (!choices && typeof fallback !== 'boolean') {
        if (key.name === 'backspace') menu.values[id] = String(value).slice(0, -1);
        else if (key.name === 'delete') menu.values[id] = '';
        else if (ch && (typeof fallback === 'number' ? /^\d$/.test(ch) : !/[\x00-\x1f\x7f-\x9f]/.test(ch))) {
          menu.values[id] = (menu.editing === id ? String(value) : '') + ch;
        } else return;
      } else return;
      showSettings(id === 'audioEngineTarget' && menu.values[id] === 'osc'
        ? 'OSC sends events to a bridge and silences Web Audio.'
        : id === 'prebake' ? 'Only use trusted scripts. Delete restores the Strudel default.' : undefined);
      menu.editing = id;
    });
    prefs.list.on('select', () => {
      const { menu } = prefs;
      if (menu.busy) return;
      menu.busy = true;
      showSettings('Saving settings…');
      run(async () => {
        try {
          const candidate = validate(menu.values);
          const config = await liveSettings(candidate);
          const restart = menu.device !== output || !isDeepStrictEqual(config, live);
          if (restart) await restartRepl(menu.device, config, candidate);
          else {
            await saveSettings(candidate);
            if (candidate.analysisHz !== settings.analysisHz) await strudel.setAnalysisRate(candidate.analysisHz);
          }
          settings = candidate;
          editor.setOptions(candidate);
          menu.busy = false;
          closeSettings();
          report(restart ? 'Settings saved. F5 to resume playback.' : 'Settings saved.');
        } catch (err) {
          menu.busy = false;
          menu.editing = undefined;
          showSettings(`Cannot save. ${err.message.split('\n')[0]}`);
        }
      });
    });

    function availableOutputs() {
      const devices = audioOutputs();
      const id = prefs.menu.device;
      if (!devices.some(device => device.id === id)) {
        devices.push({ id, label: id + ' (not listed)' });
      }
      return devices;
    }

    function openOutputs() {
      const devices = availableOutputs();
      prefs.menu.devices = devices;
      outputs.open({}, ' Settings | Audio output device ');
      const prompt = devices.length === 1 ? 'No other outputs found.' : 'Choose a device, then save in Settings.';
      const rows = devices.map(({ id, label }) => (id === output ? 'Current: ' : '') + label);
      outputs.show(prompt, rows, devices.findIndex(device => device.id === prefs.menu.device));
    }

    function chooseOutput(device) {
      prefs.menu.device = device.id;
      prefs.menu.values.output = device.id;
      showSettings('Enter saves settings. Changing output stops playback and resets sliders.');
    }

    outputs.list.on('select', (_, index) => {
      const device = prefs.menu.devices[index];
      outputs.close();
      chooseOutput(device);
    });

    function openExport() {
      const { dir, name } = parse(draft.path);
      const path = join(dir, name + '.wav');
      exportMenu = {
        previousFocus: screen.focused, fields: [path, '0', '1', '48000', '1024', 'On'],
        index: 0, cursor: path.length, replace: true, message: 'Export current draft. End cycle is exclusive.',
      };
      exportBox.show();
      exportBox.focus();
      screen.render();
    }

    function closeExport(message) {
      const { previousFocus } = exportMenu;
      exportMenu = undefined;
      exportBox.hide();
      (previousFocus.hidden ? editorPane : previousFocus).focus();
      report(message);
    }

    async function submitExport(menu) {
      const source = editor.getText();
      const fields = [...menu.fields];
      if (!source.trim()) return 'The draft is empty.';
      if (!fields[0].trim() || fields[0].endsWith('/')) return 'Enter a WAV file name.';
      if (!/\.wav$/i.test(fields[0])) fields[0] += '.wav';
      for (let i = 1; i <= 4; i++) {
        if (!/^\d+$/.test(fields[i]) || !Number.isSafeInteger(Number(fields[i]))) {
          return `${fieldLabels[i]} must be a non-negative whole number.`;
        }
        fields[i] = String(Number(fields[i]));
      }
      if (+fields[2] <= +fields[1]) return 'End cycle must be greater than start cycle.';
      if (!+fields[3]) return 'Sample rate must be positive.';
      if (!+fields[4]) return 'Maximum polyphony must be positive.';

      menu.busy = true;
      menu.message = 'Rendering WAV…';
      screen.render();
      try {
        menu.page = await browser.newPage();
        if (exportMenu !== menu) return;
        const wav = await renderWav(menu.page, source, fields, live.prebakeScript);
        if (exportMenu !== menu || quitting) return;
        menu.message = 'Saving WAV…';
        menu.saving = saveNewFile(fields[0], dest => copyFile(wav, dest, constants.COPYFILE_EXCL));
        screen.render();
        const path = await menu.saving;
        if (!quitting) closeExport(`Exported ${path}`);
      } catch (err) {
        return `Export failed. ${stripVTControlCharacters(err.message).split('\n')[0]}`;
      } finally {
        await menu.page?.close().catch(() => {});
        menu.saving = undefined;
        menu.busy = false;
      }
    }

    exportBox.on('keypress', async (ch, key) => {
      const menu = exportMenu;
      if (!menu || menu.saving) return;
      if (key.name === 'escape' || key.name === 'f8') {
        closeExport('Export cancelled.');
        await menu.page?.close().catch(() => {});
        return;
      }
      if (menu.busy || key.meta) return;
      const { fields, index, cursor } = menu;
      const value = fields[index];
      if (key.name === 'enter') {
        menu.message = await submitExport(menu);
      } else if (['up', 'down', 'tab'].includes(key.name)) {
        const step = key.name === 'up' || key.shift ? -1 : 1;
        menu.index = (index + step + fields.length) % fields.length;
        menu.cursor = fields[menu.index].length;
        menu.replace = true;
      } else if (index === fields.length - 1) {
        if (['space', 'left', 'right'].includes(key.name)) {
          fields[index] = value === 'On' ? 'Off' : 'On';
          menu.cursor = fields[index].length;
        }
      } else {
        if (key.name === 'left') menu.cursor = Math.max(0, cursor - 1);
        else if (key.name === 'right') menu.cursor = Math.min(value.length, cursor + 1);
        else if (key.name === 'home') menu.cursor = 0;
        else if (key.name === 'end') menu.cursor = value.length;
        else if (key.name === 'backspace' && cursor) {
          fields[index] = value.slice(0, cursor - 1) + value.slice(cursor);
          menu.cursor--;
        } else if (key.name === 'delete') {
          fields[index] = value.slice(0, cursor) + value.slice(cursor + 1);
        } else if (!key.ctrl && ch && !/[\x00-\x1f\x7f-\x9f]/.test(ch)) {
          fields[index] = menu.replace ? ch : value.slice(0, cursor) + ch + value.slice(cursor);
          menu.cursor = menu.replace ? ch.length : cursor + ch.length;
        } else return;
        menu.replace = false;
      }
      if (!quitting) screen.render();
    });

    function showHelp(index = 0) {
      const { menu } = help;
      if (menu.entry) {
        const rows = referenceLines(menu.entry.text, Math.max(1, help.list.width - 1));
        return help.show('Function details', rows, index);
      }
      const query = menu.query.toLowerCase();
      const entries = reference ?? [];
      menu.matches = menu.prefix
        ? entries.flatMap(entry => entry.names).filter(name => name.toLowerCase().startsWith(query))
          .sort((a, b) => a.localeCompare(b)).map(name => ({ names: [name] }))
        : entries.filter(entry => entry.names.some(name => name.toLowerCase().includes(query)));
      const rows = menu.matches.map(entry => entry.names.join(', '));
      if (!rows.length) rows.push(menu.message || 'No matching functions.');
      help.show(`Filter: ${menu.query}`, rows, index);
    }

    async function openHelp(prefix = '') {
      const menu = help.open({ prefix, query: prefix }, prefix ? ' Complete function ' : ' Function reference ');
      const word = editor.wordAtCursor();
      if (!reference) {
        menu.message = 'Loading reference from strudel.cc…';
        showHelp();
        try {
          referenceRequest ??= withPage(patternContext, readReference);
          reference = await referenceRequest;
          menu.message = '';
        } catch {
          referenceRequest = undefined;
          menu.message = 'Could not load reference. Reopen to retry.';
        }
        if (help.menu !== menu) return;
      }
      if (!menu.prefix && !menu.query && menu.previousFocus === editorPane) {
        menu.entry = reference?.find(entry => entry.names.includes(word));
      }
      showHelp();
    }

    function onFilter(picker, accepts, refresh) {
      picker.list.on('keypress', (ch, key) => {
        const { menu } = picker;
        if (!menu || key.ctrl || key.meta || !accepts(menu, ch, key)) return;
        if (key.name === 'backspace') menu.query = menu.query.slice(0, -1);
        else if (ch && !/[\x00-\x1f\x7f]/.test(ch)) menu.query += ch;
        else return;
        refresh();
      });
    }
    onFilter(help, (menu, ch, key) => !menu.entry && (key.name === 'backspace' || /^[\w$]$/.test(ch)), showHelp);
    onFilter(patterns, menu => !menu.busy && !menu.replacement, showPatterns);
    onFilter(sounds, (_, ch, key) => key.name !== 'space', () => {
      sounds.menu.tabAnchor = undefined;
      filterSounds();
    });

    help.list.on('select', (_, index) => {
      const { menu } = help;
      const entry = menu.matches?.[index];
      if (menu.entry || !entry) return;
      if (!menu.prefix) {
        menu.entry = entry;
        return showHelp();
      }
      editor.completeWord(entry.names[0]);
      help.close();
    });
    help.list.key('tab', () => {
      const { menu } = help;
      if (!menu.entry) return;
      const index = (menu.matches ?? reference).indexOf(menu.entry);
      menu.entry = undefined;
      showHelp(index);
    });
    for (const list of [help.list, sounds.list]) {
      list.key(['pageup', 'pagedown'], (_, key) => {
        list.move(Math.max(1, list.height) * (key.name === 'pageup' ? -1 : 1));
        screen.render();
      });
    }
    screen.on('resize', () => {
      if (help.menu?.entry) showHelp(help.list.selected);
    });

    function filterSounds(anchor) {
      const { menu } = sounds;
      const banks = menu.view === 'banks';
      const names = menu.catalog?.[menu.view] ?? [];
      const kind = banks ? 'drum banks' : 'sounds';
      const query = menu.query.toLowerCase();
      menu.matches = names.filter(name => name.toLowerCase().includes(query));
      const emptyMessage = menu.loadMessage || (names.length
        ? `No matching ${kind}.` : `No ${kind} are available.`);
      sounds.box.setLabel(banks ? ' Sounds | [Drum banks] ' : ' [Sounds] | Drum banks ');
      const index = anchor ? menu.matches.findIndex(name => name.localeCompare(anchor) >= 0) : 0;
      const rows = menu.matches.length ? menu.matches : [emptyMessage];
      sounds.show(`Filter: ${menu.query}`, rows, index < 0 ? rows.length - 1 : index);
    }

    function openSounds() {
      const menu = sounds.open({ view: 'sounds', query: '', loadMessage: 'Loading sounds from strudel.cc…' });
      filterSounds();
      run(async () => {
        if (sounds.menu !== menu) return;
        try {
          menu.catalog = await strudel.soundCatalog();
          menu.loadMessage = '';
        } catch {
          menu.loadMessage = 'Could not load sounds from strudel.cc. Reopen to retry.';
        }
        if (sounds.menu === menu) filterSounds();
      });
    }

    sounds.list.key('space', () => {
      const { menu } = sounds;
      const name = menu.matches[sounds.list.selected];
      if (menu.view !== 'sounds' || !name || menu.previewing) return;
      menu.previewing = true;
      run(async () => {
        try {
          if (sounds.menu === menu) await strudel.previewSound(menu.catalog.previews.get(name));
        } finally {
          menu.previewing = false;
        }
      });
    });
    sounds.list.key('tab', () => {
      const { menu } = sounds;
      const toBanks = menu.view === 'sounds';
      const name = menu.matches[sounds.list.selected] ?? menu.tabAnchor;
      menu.tabAnchor = name;
      menu.view = toBanks ? 'banks' : 'sounds';

      let counterpart;
      if (name) {
        const { bankBySound } = menu.catalog;
        counterpart = toBanks
          ? bankBySound.get(name)
          : menu.catalog.sounds.find(sound => bankBySound.get(sound) === name);
      }
      if (toBanks && counterpart && !counterpart.toLowerCase().includes(menu.query.toLowerCase())) {
        menu.query = counterpart;
      }
      filterSounds(counterpart ?? name);
    });
    sounds.list.on('select', (_, index) => {
      const name = sounds.menu.matches[index];
      if (!name) return;
      editor.insertText(name);
      sounds.close(editorPane);
    });

    function showPatterns() {
      const { menu } = patterns;
      if (menu.busy) return patterns.show(menu.busy, []);
      if (menu.replacement) {
        patterns.box.setLabel(' Unsaved draft ');
        const prompt = `Open ${menu.replacement.title}?`;
        return patterns.show(prompt, ['Save and open', 'Discard and open', 'Cancel']);
      }
      const feeds = patternFeeds.map((name, index) => index === menu.feed ? `[${name}]` : name);
      const local = patternFeeds[menu.feed] === 'Local';
      const page = local ? '' : ` | Page ${menu.page + 1}`;
      patterns.box.setLabel(` Patterns | ${feeds.join(' ')}${page} `);
      const query = menu.query.trim().toLowerCase();
      menu.matches = menu.entries.filter(entry => entry.search.includes(query));
      const rows = menu.matches.map(({ title, author }) => author ? `${title} by ${author}` : title);
      if (!rows.length) {
        const empty = local ? 'No .strudel files in this directory.' : 'No patterns on this page.';
        rows.push(menu.message || (menu.entries.length ? 'No matches.' : empty));
      }
      patterns.show(`Filter: ${menu.query}`, rows);
    }

    async function loadPatternPage(index) {
      const { menu } = patterns;
      menu.page = index;
      menu.entries = [];
      menu.hasNext = false;
      const feed = patternFeeds[menu.feed];
      const local = feed === 'Local';
      menu.message = local ? 'Loading local patterns…' : 'Loading web patterns…';
      showPatterns();

      const request = local ? localPatterns(dirname(draft.path)) : menu.readPage(feed.toLowerCase(), index);
      menu.request = request;
      const result = await request.catch(() => null);
      if (patterns.menu !== menu || menu.request !== request) return;
      if (result) {
        menu.entries = result.entries;
        menu.hasNext = result.hasNext;
        menu.message = '';
      } else {
        menu.message = local ? 'Could not read this directory.' : 'Could not load web patterns. Reopen to retry.';
      }
      showPatterns();
    }

    function openPatterns() {
      patterns.open({ feed: 0, query: '', readPage: webPatterns(patternContext) });
      void loadPatternPage(0);
    }

    function playDraft() {
      const source = editor.getText();
      run(async () => {
        await strudel.play(source);
        playing = true;
        await refreshControls();
        report('Evaluation sent.');
      });
    }

    async function openPattern(entry) {
      const name = entry.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 60).replace(/^-+|-+$/g, '');
      const path = entry.path ?? join(dirname(file), `${name || 'web-pattern'}.strudel`);
      const code = entry.path ? await readFile(path, 'utf8') : entry.code;
      editor.setText(code);
      draft = { path, savedSource: editor.getText(), newFile: !entry.path };
      editorPane.setLabel(` ${path} `);
      lastStatus = `Opened ${entry.title}`;
      patterns.close(editorPane);
      if (settings.patternAutoStart) playDraft();
    }

    function cancelPatternPicker() {
      const { menu } = patterns;
      if (menu.busy) return;
      if (!menu.replacement) return patterns.close();
      menu.replacement = undefined;
      showPatterns();
    }

    patterns.list.key('tab', () => {
      const { menu } = patterns;
      if (menu.busy || menu.replacement) return;
      menu.feed = (menu.feed + 1) % patternFeeds.length;
      void loadPatternPage(0);
    });
    patterns.list.key(['pageup', 'pagedown'], (_, key) => {
      const { busy, replacement, page, hasNext } = patterns.menu;
      if (busy || replacement) return;
      if (key.name === 'pageup' && page > 0) void loadPatternPage(page - 1);
      if (key.name === 'pagedown' && hasNext) void loadPatternPage(page + 1);
    });
    patterns.list.on('select', (_, index) => {
      const { menu } = patterns;
      if (menu.busy) return;
      const source = editor.getText();
      const entry = menu.replacement ?? menu.matches[index];
      if (!entry) return;
      if (!menu.replacement && source !== draft.savedSource) {
        menu.replacement = entry;
        return showPatterns();
      }
      if (menu.replacement && index === 2) return cancelPatternPicker();

      const save = menu.replacement && index === 0;
      const target = draft;
      menu.busy = save ? 'Saving draft…' : `Opening ${entry.title}…`;
      showPatterns();
      run(async () => {
        try {
          if (save) await saveDraft(target, source);
          await openPattern(entry);
        } finally {
          menu.busy = undefined;
          if (patterns.menu === menu) {
            if (source === target.savedSource) menu.replacement = undefined;
            showPatterns();
          }
        }
      });
    });

    editorPane.key('f4', () => run(async () => {
      await refreshControls();
      if (controls.hidden || screen.focused !== editorPane) return;
      controls.focus();
      report('Controls: ↑/↓ select, ←/→ adjust. F4 returns to the draft.');
    }));

    controls.key('f4', () => {
      editorPane.focus();
      report('Editing draft.');
    });
    controls.key(['up', 'down'], (_, key) => run(() =>
      refreshControls(selected + (key.name === 'up' ? -1 : 1))
    ));
    controls.key(['left', 'right'], (_, key) => run(async () => {
      if (!playing) return;
      await strudel.nudge(selected, key.name === 'left' ? 'ArrowLeft' : 'ArrowRight');
      await refreshControls();
    }));

    await new Promise(quit => {
      for (const pane of [editorPane, controls]) {
        pane.key(['pageup', 'pagedown'], (_, key) => {
          if (!visibleLogRows) return;
          const latest = Math.max(0, logLines.length - visibleLogRows);
          const step = key.name === 'pageup' ? -visibleLogRows : visibleLogRows;
          const start = clamp((logTop ?? latest) + step, 0, latest);
          logTop = start === latest ? null : start;
          screen.render();
        });
        pane.key('f1', () => openHelp());
        pane.key('f8', openExport);
        pane.key('f2', openSounds);
        pane.key('f7', openPatterns);
        pane.key('f5', playDraft);
        pane.key('f10', openSettings);
        pane.key('C-s', () => {
          const target = draft;
          const source = editor.getText();
          run(() => saveDraft(target, source));
        });
      }
      screen.key('f6', () => run(async () => {
        const stopped = await strudel.stop();
        playing = false;
        await refreshControls();
        report(stopped ? 'Stopped.' : 'Already stopped.');
      }));
      screen.key('C-c', () => { quitting = true; quit(); });
      editorPane.focus();
      screen.render();
    });

    await pending;
    await exportMenu?.saving;
  } finally {
    editor?.destroy();
    screen?.destroy();
    await browser.close();
  }
}

// Node 20 lacks import.meta.main. Resolve the symlink used by npm and npx.
const entry = process.argv[1];
if (import.meta.main ?? (entry && existsSync(entry) && realpathSync(entry) === fileURLToPath(import.meta.url))) {
  await main();
}
