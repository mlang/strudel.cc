#!/usr/bin/env node
import blessed from 'blessed';
import { chromium } from 'playwright';
import { constants, copyFile, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { isDeepStrictEqual, parseArgs, stripVTControlCharacters } from 'node:util';

const configDir = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'strudel.cc');
const settingsPath = join(configDir, 'settings.json');

const origin = 'https://strudel.cc';
const timeout = 8000;
const replSelector = 'astro-island[component-export="Repl"]';
const errorSelector = 'div > div.text-background.bg-foreground.w-full';
const clamp = (value, min, max) => Math.max(min, Math.min(value, max));
const patternFeeds = ['Featured', 'Latest', 'Examples', 'Local'];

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
  ['consoleRows', 'Console height (rows)', 5],
  ['analysisHz', 'Analysis updates per second (0–20)', 4],
  ['zen', 'Zen mode (hide console and hints)', false],
];

const defaults = Object.fromEntries(fields.map(([key, , value]) => [key, value]));

function minimumFor(key) {
  return key === 'consoleRows' || key === 'analysisHz' ? 0 : 1;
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

function errorLine(err) {
  return stripVTControlCharacters(String(err.message ?? err)).split(/[\r\n]/, 1)[0];
}

function shortcutLine(width, hasControls, f5) {
  const tools = 'F1 Help F2 Sounds' + (hasControls ? ' F4 Sliders' : '');
  const patterns = `${f5} F6 Stop F7 Open F8 WAV`;
  const settings = 'F10 Setup';
  const space = Math.max(2, width - tools.length - patterns.length - settings.length);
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
  const labels = readings.map(({ id }) => displayText(id.replace(/[\x00-\x1f\x7f-\x9f]/g, '')));
  const idWidth = labels.reduce((width, label) => Math.max(width, cells(label)), 8);
  return readings.map(({ peak, rms, max }, i) => {
    const label = labels[i] + ' '.repeat(idWidth - cells(labels[i]));
    return `${label}  Peak ${db(peak)}  RMS ${db(rms)}  Max ${db(max)} dBFS${max >= 1 ? ' OVER' : ''}`;
  });
}

async function replaceCode(page, source) {
  await page.locator('.cm-content').first().click();
  await page.keyboard.press('Control+a');
  if (source) await page.keyboard.insertText(source);
  else await page.keyboard.press('Backspace');
}

// Runs in the REPL page. The returned function changes the reporting rate.
function installAnalysis(rate) {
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
      for (const value of samples) {
        meter.peak = Math.max(meter.peak, Math.abs(value));
        meter.power += value * value;
      }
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
}

async function connectStrudel(browser, config, { onConsoleMessage, onAnalysis, onError, onPlaybackChange, analysisHz }) {
  const page = await browser.newPage();
  await configurePage(page, config);
  await page.exposeFunction('tuiAppendConsoleMessage', onConsoleMessage);
  await page.addInitScript(() => {
    document.addEventListener('strudel.log', ({ detail }) => {
      void window.tuiAppendConsoleMessage(String(detail.message));
    });
  });
  await page.goto(origin, { waitUntil: 'domcontentloaded' });

  const cm = page.locator('.cm-content').first();
  const sliders = cm.locator('input[type=range]');
  const soundsTab = page.locator('#sounds-tab');
  const soundRows = soundsTab.locator('span.cursor-pointer');
  await cm.waitFor();
  page.setDefaultTimeout(3000);

  await page.exposeFunction('tuiSetEvalError', message => onError(browser, message));
  await page.exposeFunction('tuiPlaybackChanged', started => onPlaybackChange(browser, started));
  // The scheduler can change without a DOM update or audio metering.
  // Direct reads and the timer share the same last observed state.
  const readPlaying = await page.evaluateHandle(() => {
    let started;
    function read() {
      started = window.getIsStarted?.() === true;
      return started;
    }
    read();
    setInterval(() => {
      const previous = started;
      if (read() !== previous) void window.tuiPlaybackChanged(started);
    }, 100);
    return read;
  });
  await page.locator(replSelector).evaluate((island, selector) => {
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
  }, `:scope > ${errorSelector}`);

  let setRate;
  if (config.audioEngineTarget === 'webaudio') {
    await page.exposeFunction('tuiAnalysis', readings => onAnalysis(browser, readings));
    setRate = await page.evaluateHandle(installAnalysis, analysisHz);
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

    playback() {
      return sliders.evaluateAll((inputs, read) => {
        const playing = read();
        return { playing, values: playing ? inputs.map(input => input.value) : [] };
      }, readPlaying);
    },

    async nudge(index, key) {
      if (index < await sliders.count()) await sliders.nth(index).press(key);
    },

    renderWav(source, settings, signal, save) {
      // Export stops the REPL scheduler, so use a separate browser context.
      return withPage(browser, async renderPage => {
        signal.throwIfAborted();
        const cancel = () => void renderPage.close().catch(() => {});
        signal.addEventListener('abort', cancel);
        try {
          const { prebakeScript } = config;
          if (prebakeScript !== undefined) await configurePage(renderPage, { prebakeScript });
          await renderPage.goto(origin, { waitUntil: 'domcontentloaded' });
          await replaceCode(renderPage, source);
          await renderPage.getByRole('button', { name: 'export', exact: true }).click();
          const [, start, end, rate, voices, orbits] = settings;
          for (const [index, value] of [start, end, rate, voices].entries()) {
            await renderPage.getByRole('spinbutton').nth(index).fill(value);
          }
          await renderPage.getByRole('checkbox', { name: 'Multi Channel Orbits' }).setChecked(orbits === 'On');
          const error = renderPage.locator(`${replSelector} > ${errorSelector}`);
          const renderTimeout = { timeout: 300_000 };
          const [download] = await Promise.all([
            Promise.race([
              renderPage.waitForEvent('download', renderTimeout),
              renderPage.waitForEvent('pageerror', renderTimeout).then(err => { throw err; }),
              error.waitFor(renderTimeout).then(async () => { throw new Error(await error.innerText()); }),
            ]),
            renderPage.getByRole('button', { name: 'Export to WAV' }).click(),
          ]);
          const wav = await download.path();
          if (await error.isVisible()) throw new Error(await error.innerText());
          signal.throwIfAborted();
          // Playwright deletes downloads when the context closes.
          return await save(wav);
        } finally {
          signal.removeEventListener('abort', cancel);
        }
      });
    },

    async soundCatalog() {
      // The editor can appear before Strudel has installed the sound API.
      await page.waitForFunction(() => typeof window.getSound === 'function', null, { timeout: 15000 });
      if (!await soundsTab.isVisible()) {
        await page.getByRole('button', { name: 'sounds', exact: true }).click();
      }
      const previews = new Map();
      const bankBySound = new Map();
      for (const category of ['samples', 'drums', 'synths', 'wavetables', 'user']) {
        await soundsTab.locator(`button#${category}`).click();
        const entries = await soundRows.evaluateAll(rows => rows.map(row => {
          const label = row.textContent.trim();
          const name = label.replace(/\(\d+\)$/, '');
          // The web label can count pitches instead of selectable sample indices.
          const samples = window.getSound(name)?.data?.samples;
          return { name, label, count: Array.isArray(samples) ? samples.length : 0 };
        }));
        for (const { name, label, count } of entries) {
          if (!name || /[\x00-\x1f\x7f]/.test(name)) continue;
          previews.set(name, { category, label, count });
          const separator = name.lastIndexOf('_');
          if (category === 'drums' && separator > 0) bankBySound.set(name, name.slice(0, separator));
        }
      }
      const byName = (a, b) => a.localeCompare(b);
      const banks = new Set(bankBySound.values());
      return { sounds: [...previews.keys()].sort(byName), banks: [...banks].sort(byName), bankBySound, previews };
    },

    async previewSound(name, { category, label, count, variant = 0 }) {
      if (count > 1) {
        // Trigger the selected index independently of the running pattern.
        return page.evaluate(async ({ s, n }) => {
          const sound = window.getSound(s);
          const value = { s, n, clip: 1, release: 0.5, sustain: 1, duration: 0.5 };
          // Load before scheduling so a cold cache doesn't miss the onset.
          await window.getSampleBuffer(value, sound.data.samples);
          const start = window.getAudioContext().currentTime + 0.05;
          const voice = await sound.onTrigger(start, value, () => voice.node.disconnect());
          if (!voice?.node) throw new Error(`Cannot preview ${s}:${n}`);
          window.connectToDestination(voice.node);
        }, { s: name, n: variant });
      }
      await soundsTab.locator(`button#${category}`).click();
      const row = soundRows.and(soundsTab.getByText(label, { exact: true }));
      await row.click({ delay: 350 });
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

// Playwright runs this function in the reference page, without module scope.
function parseReference(headings) {
  return headings.map(heading => {
    const clean = text => text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ' ').trim();
    const name = clean(heading.innerText);
    const names = [name], parts = [{ text: name }];
    let section = '';
    let number = 0;
    function addPart(node) {
      const canHaveExamples = !section || section === 'Examples';
      if (canHaveExamples && node.nodeName === 'PRE') {
        const code = node.textContent.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ' ');
        if (code.trim()) parts.push({ number: ++number, code });
      } else if (canHaveExamples && node.querySelector?.('pre')) {
        for (const child of node.childNodes) addPart(child);
      } else {
        const text = clean(node.innerText ?? node.textContent);
        if (!text) return;
        if (text.startsWith('Synonyms:')) {
          names.push(...text.slice(9).trim().split(/,\s*/));
          parts[0].text += '\n' + text;
        } else if (section && parts.at(-1).text === section) {
          parts.at(-1).text += '\n' + text;
        } else {
          parts.push({ text });
        }
      }
    }
    for (let node = heading.nextElementSibling; node && node.tagName !== 'H2'; node = node.nextElementSibling) {
      // Syntax, Arguments and Returns also use <pre>. Some entries (all, each)
      // include runnable snippets in the description before the first section.
      if (node.tagName === 'H4') {
        section = clean(node.innerText);
        if (section === 'Examples') continue;
      }
      addPart(node);
    }
    return { names, parts };
  });
}

function referenceLines(text, width) {
  const rows = [];
  for (let line of text.split('\n')) {
    line = displayText(line);
    while (cells(line) > width) {
      const limit = offsetAt(line, width);
      const space = line.lastIndexOf(' ', limit);
      const end = space > 0 ? space : limit;
      rows.push(end ? line.slice(0, end) : '?');
      line = line.slice(end || nextOffset(line, 0)).trimStart();
    }
    rows.push(line);
  }
  return rows;
}

// Code rows carry their logical position. A heading selects the whole example.
function referenceRows(entry, width, exampleCode) {
  const rows = [];
  for (const part of entry.parts) {
    if (rows.length) rows.push({ text: '' });
    if (!part.number) {
      for (const text of referenceLines(part.text, width)) rows.push({ text });
      continue;
    }
    for (const text of referenceLines(`# Example ${part.number}`, width)) rows.push({ text, part });
    // Match the editor's fixed-width wrapping, including empty lines.
    for (const [row, line] of exampleCode(part).split('\n').entries()) {
      for (const { offset, text } of wrapLine(line, width)) {
        rows.push({ text, part, row, offset });
      }
    }
  }
  return rows;
}

function referenceIndex(rows, anchor) {
  if (anchor.row === undefined) return rows.findIndex(item => item.part === anchor.part);
  return rows.findLastIndex(item =>
    item.part === anchor.part && item.row === anchor.row && item.offset <= anchor.offset);
}

function matchReference(entries, query, complete) {
  const search = query.toLowerCase();
  if (complete) {
    return entries.flatMap(entry => entry.names).filter(name => name.toLowerCase().startsWith(search))
      .sort((a, b) => a.localeCompare(b)).map(name => ({ names: [name] }));
  }
  return entries.filter(entry => entry.names.some(name => name.toLowerCase().includes(search)));
}

async function readReference(page) {
  const response = await page.goto(`${origin}/reference`, { waitUntil: 'domcontentloaded', timeout });
  if (!response?.ok()) throw new Error('Could not load Strudel reference.');
  const entries = await page.locator('h2[id]').evaluateAll(parseReference);
  if (!entries.length) throw new Error('Empty Strudel reference.');
  return entries;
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

// Offsets count UTF-16 code units in the source line. Columns and widths
// count terminal cells. Both offsets and columns start at zero.
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const ascii = /^[\x20-\x7e]*$/;
const tab = '    '; // Match Blessed's default expansion, including in reference examples.

// Keep offsets in the original string. Only the text sent to the terminal is
// expanded and composed, so saving and evaluating preserve the source.
function displayText(text) {
  return text.replaceAll('\t', tab).normalize('NFC');
}

function cells(text) {
  return blessed.unicode.strWidth(displayText(text));
}

function previousOffset(line, offset) {
  if (!offset) return 0;
  return graphemes.segment(line).containing(offset - 1).index;
}

function nextOffset(line, offset) {
  if (offset >= line.length) return line.length;
  const { index, segment } = graphemes.segment(line).containing(offset);
  return index + segment.length;
}

// Return the first grapheme boundary at or after offset.
// Joining lines or deleting text can create a new grapheme across the edit.
function snapOffset(line, offset) {
  return offset ? nextOffset(line, offset - 1) : 0;
}

function columnAt(line, offset) {
  return cells(line.slice(0, offset));
}

// A column inside a wide character or tab maps to its start.
function offsetAt(line, column) {
  for (const { index, segment } of graphemes.segment(line)) {
    column -= cells(segment);
    if (column < 0) return index;
  }
  return line.length;
}

// A cut through a wide character leaves blank cells at the left edge.
function windowText(line, left, width) {
  line = displayText(line);
  if (ascii.test(line)) return line.slice(left, left + width);
  if (!left && cells(line) <= width) return line;
  let text = '', column = 0;
  for (const { segment } of graphemes.segment(line)) {
    const start = column;
    column += cells(segment);
    if (column > left + width) {
      if (width === 1 && start === left) return '?';
      break;
    }
    if (start >= left) text += segment;
    else if (column > left) text += ' '.repeat(column - left);
  }
  return text;
}

// Each row records the original offset used to enter an example from the reference.
function wrapLine(line, width) {
  const rows = [];
  if (ascii.test(line)) {
    for (let offset = 0; offset < Math.max(1, line.length); offset += width) {
      rows.push({ offset, text: line.slice(offset, offset + width) });
    }
    return rows;
  }
  let offset = 0, text = '', used = 0;
  for (const { index, segment } of graphemes.segment(line)) {
    let part = displayText(segment);
    let size = cells(part);
    if (size > width) {
      part = segment === '\t' ? tab.slice(0, width) : '?';
      size = part.length;
    }
    if (used + size > width) {
      rows.push({ offset, text });
      offset = index;
      text = '';
      used = 0;
    }
    text += part;
    used += size;
  }
  rows.push({ offset, text });
  return rows;
}

const pairs = new Map([ ['(', ')'], ['[', ']'], ['{', '}'] ]);

// Return logical coordinates, even when the matching bracket is off screen.
function bracketHint(lines, row, offset) {
  const brackets = '()[]{}';
  const line = lines[row];

  let index = brackets.indexOf(line[offset]);
  if (index < 0) index = brackets.indexOf(line[--offset]);
  if (index < 0) return '';

  const from = brackets[index];
  const to = brackets[index ^ 1];
  const step = index % 2 ? -1 : 1;
  let depth = 0;

  for (; row >= 0 && row < lines.length; row += step) {
    for (; offset >= 0 && offset < lines[row].length; offset += step) {
      const ch = lines[row][offset];
      if (ch === from) depth++;
      if (ch === to && --depth === 0) {
        return `Matching ${to} at line ${row + 1}, column ${columnAt(lines[row], offset) + 1}.`;
      }
    }
    offset = step > 0 ? 0 : (lines[row - 1]?.length ?? 0) - 1;
  }

  return `Unmatched ${from}`;
}

function editorView(lines, row, offset, width, height, options, top, leftColumn, cache) {
  const digits = String(lines.length).length;
  const gutter = options.lineNumbers && width > digits + 1 ? digits + 1 : 0;
  width = Math.max(1, width - gutter);
  height = Math.max(1, height);
  const wrap = options.wrap;

  // Meter updates repaint the screen even when no text has changed.
  cache.length = wrap ? lines.length : 0;
  function wrapped(i) {
    const entry = cache[i];
    if (entry && entry.line === lines[i] && entry.width === width) return entry.rows;
    const rows = wrapLine(lines[i], width);
    cache[i] = { line: lines[i], width, rows };
    return rows;
  }

  let cursorRow = row, extraRow = 0;
  const line = lines[row];
  let cursorColumn;
  if (wrap) {
    leftColumn = 0;
    const parts = wrapped(row);
    cursorRow = parts.findLastIndex(part => part.offset <= offset);
    const part = parts[cursorRow];
    cursorColumn = offset === line.length ? cells(part.text) : cells(line.slice(part.offset, offset));
    // A full last row needs a cursor position on the following row.
    if (cursorColumn === width) {
      cursorRow++;
      extraRow = 1;
      cursorColumn = 0;
    }
    for (let i = 0; i < row; i++) cursorRow += wrapped(i).length;
  } else {
    const column = columnAt(line, offset);
    const characterWidth = cells(line.slice(offset, nextOffset(line, offset)));
    const visibleWidth = clamp(characterWidth, 1, width);
    leftColumn = clamp(leftColumn, column + visibleWidth - width, column);
    cursorColumn = column - leftColumn;
  }

  top = clamp(top, cursorRow - height + 1, cursorRow);
  let firstRow = wrap ? 0 : top;
  let wrappedRow = wrap ? top : 0;
  const span = i => wrap ? wrapped(i).length + (i === row ? extraRow : 0) : 1;
  while (wrappedRow >= span(firstRow)) wrappedRow -= span(firstRow++);

  const rows = [];
  for (let i = firstRow; i < lines.length && rows.length < height; i++) {
    for (; wrappedRow < span(i) && rows.length < height; wrappedRow++) {
      const number = gutter ? (wrappedRow ? '' : String(i + 1)).padStart(gutter - 1) + ' ' : '';
      const text = number + (wrap ? wrapped(i)[wrappedRow]?.text ?? '' : windowText(lines[i], leftColumn, width));
      rows.push(options.highlight && i === row ? '\x1b[7m' + text + '\x1b[27m' : text);
    }
    wrappedRow = 0;
  }

  return {
    top, leftColumn,
    x: gutter + cursorColumn,
    y: cursorRow - top,
    text: rows.join('\n'),
  };
}

// Blessed clips even non-wrapping boxes by UTF-16 length, dropping the end
// of a full row containing e.g. 𝄞. The editor already fits each row in cells.
class EditorPane extends blessed.box {
  _wrapContent(content, width) {
    return super._wrapContent(content, Math.max(width, content.length));
  }
}

class TerminalEditor {
  #pane;
  #settings;
  #onComplete;
  #lines;
  // Source positions use a zero-based row and a UTF-16 offset within that line.
  #row;
  #offset;
  #goalColumn; // Terminal cells from the start of the logical line.
  #view;
  #wrapCache = [];
  #mark;
  #killBuffer;
  #lastWasKill;

  constructor(pane, { settings, killBuffer, onComplete }, text, position) {
    this.#pane = pane;
    this.#killBuffer = killBuffer;
    this.#onComplete = onComplete;
    this.#settings = settings;
    this.setText(text, position);
    pane.on('keypress', this.#onKeypress);
  }

  // The caller owns the pane and screen, so don't destroy either here.
  destroy() {
    this.#pane.removeListener('keypress', this.#onKeypress);
  }

  getText() {
    return this.#lines.join('\n');
  }

  cursor() {
    return { row: this.#row, offset: this.#offset };
  }

  setText(text, { row = 0, offset = 0, top = 0 } = {}) {
    this.#lines = text.replace(/\r\n/g, '\n').split('\n');
    this.#row = clamp(row, 0, this.#lines.length - 1);
    const line = this.#lines[this.#row];
    this.#offset = snapOffset(line, clamp(offset, 0, line.length));
    this.#wrapCache = [];
    this.#view = { top, leftColumn: 0 };
    this.#goalColumn = null;
    this.#mark = null;
    this.#lastWasKill = false;
  }

  // Programmatic edits don't render: the caller may also be closing a picker
  // or updating a label before the next screen.render().
  insertText(text) {
    this.#mark = null;
    this.#lastWasKill = false;
    const line = this.#lines[this.#row];
    const before = line.slice(0, this.#offset);
    const after = line.slice(this.#offset);
    const parts = text.replace(/\r\n/g, '\n').split('\n');

    if (parts.length === 1) {
      this.#lines[this.#row] = before + parts[0] + after;
      this.#offset += parts[0].length;
    } else {
      const last = parts.pop();
      parts[0] = before + parts[0];
      this.#lines.splice(this.#row, 1, ...parts, last + after);
      this.#row += parts.length;
      this.#offset = last.length;
    }
    this.#offset = snapOffset(this.#lines[this.#row], this.#offset);
    this.#goalColumn = null;
  }

  // Treat the position just after a word as belonging to that word, too.
  #wordRange() {
    const line = this.#lines[this.#row];
    const left = line.slice(0, this.#offset).match(/[\p{ID_Continue}$]+$/u)?.[0] ?? '';
    const right = line.slice(this.#offset).match(/^[\p{ID_Continue}$]+/u)?.[0] ?? '';
    return { left, right };
  }

  wordAtCursor() {
    const { left, right } = this.#wordRange();
    return left + right;
  }

  completeWord(name) {
    const { left, right } = this.#wordRange();
    const line = this.#lines[this.#row];
    const start = this.#offset - left.length;
    const end = this.#offset + right.length;
    this.#lines[this.#row] = line.slice(0, start) + line.slice(end);
    this.#offset = start;
    this.insertText(name);
  }

  hint() {
    if (this.#mark) {
      const { row, offset } = this.#mark;
      return `Mark at line ${row + 1}, column ${columnAt(this.#lines[row], offset) + 1}. Ctrl-W cuts the region.`;
    }
    return this.#settings.matching ? bracketHint(this.#lines, this.#row, this.#offset) : '';
  }

  // Call after layout in the screen's prerender handler.
  // Surrounding rows scroll with the editable text but stay outside the buffer.
  paint(context) {
    const pane = this.#pane;
    const lines = context ? [...context.before, ...this.#lines, ...context.after] : this.#lines;
    const row = this.#row + (context?.before.length ?? 0);
    // Inline code follows the reference layout, regardless of the draft settings.
    const options = context ? { ...this.#settings, wrap: true, lineNumbers: false } : this.#settings;
    this.#view = editorView(
      lines, row, this.#offset, context?.width ?? (pane.width - pane.iwidth), pane.height - pane.iheight,
      options, this.#view.top, this.#view.leftColumn, this.#wrapCache,
    );
    if (pane.content !== this.#view.text) pane.setContent(this.#view.text);
  }

  // Call after painting, only when the editor owns focus.
  placeCursor() {
    const pane = this.#pane;
    const { program } = pane.screen;
    if (!pane.lpos) {
      program.hideCursor();
      return;
    }
    program.cup(
      pane.lpos.yi + pane.itop + this.#view.y,
      pane.lpos.xi + pane.ileft + this.#view.x,
    );
    program.showCursor();
  }

  #kill(row, offset) {
    const backward = row < this.#row || (row === this.#row && offset < this.#offset);
    if (backward) {
      [this.#row, row] = [row, this.#row];
      [this.#offset, offset] = [offset, this.#offset];
    }
    this.#mark = null;
    const lines = this.#lines.slice(this.#row, row + 1);
    const before = lines[0].slice(0, this.#offset);
    const after = lines.at(-1).slice(offset);
    lines[lines.length - 1] = lines.at(-1).slice(0, offset);
    lines[0] = lines[0].slice(this.#offset);
    const text = lines.join('\n');
    if (!text) return;

    this.#lines.splice(this.#row, lines.length, before + after);
    this.#offset = snapOffset(before + after, this.#offset);
    const previous = this.#lastWasKill ? this.#killBuffer.text : '';
    this.#killBuffer.text = backward ? text + previous : previous + text;
    this.#lastWasKill = true;
  }

  #killWord() {
    for (let row = this.#row; row < this.#lines.length; row++) {
      const start = row === this.#row ? this.#offset : 0;
      const word = this.#lines[row].slice(start).match(/[\p{ID_Continue}$]+/u);
      if (word) return this.#kill(row, snapOffset(this.#lines[row], start + word.index + word[0].length));
    }
    this.#kill(this.#lines.length - 1, this.#lines.at(-1).length);
  }

  #onKeypress = (ch, key) => {
    const line = this.#lines[this.#row];
    const render = () => this.#pane.screen.render();
    let name = key.name;
    if (name !== 'up' && name !== 'down') this.#goalColumn = null;

    if (key.ctrl && !key.meta && name === 'k') {
      if (this.#offset < line.length) this.#kill(this.#row, line.length);
      else if (this.#row + 1 < this.#lines.length) this.#kill(this.#row + 1, 0);
      return render();
    }
    if (key.meta && !key.ctrl && !key.shift && name === 'd') {
      this.#killWord();
      return render();
    }
    if (key.ctrl && !key.meta && name === 'w' && this.#mark) {
      this.#kill(this.#mark.row, this.#mark.offset);
      return render();
    }

    this.#lastWasKill = false;
    // Blessed reports the NUL sent by Ctrl-Space as Ctrl-backtick.
    if (key.sequence === '\x00') {
      this.#mark = this.cursor();
      return render();
    }
    if (key.meta) return;
    if (key.ctrl) {
      if (name === 'y' && this.#killBuffer.text) {
        this.insertText(this.#killBuffer.text);
        return render();
      }
      if (name !== 'd') return;
      name = 'delete';
    }
    if (name === 'pageup' || name === 'pagedown') return;
    if (name === 'delete' || name === 'backspace') this.#mark = null;

    if (name === 'tab' && this.#settings.complete) {
      const { left } = this.#wordRange();
      if (left) {
        this.#onComplete(left);
        return;
      }
    }

    if (this.#settings.closeBrackets) {
      if (pairs.has(ch)) {
        const offset = this.#offset;
        this.insertText(ch + pairs.get(ch));
        this.#offset = offset + 1;
        return render();
      }
      if (ch && ')]}'.includes(ch) && line[this.#offset] === ch) {
        this.#offset = nextOffset(line, this.#offset);
        return render();
      }
      const previous = line[this.#offset - 1];
      if (name === 'backspace' && pairs.has(previous) && pairs.get(previous) === line[this.#offset]
          && nextOffset(line, this.#offset) === this.#offset + 1) {
        this.#lines[this.#row] = line.slice(0, this.#offset - 1) + line.slice(this.#offset + 1);
        this.#offset = snapOffset(this.#lines[this.#row], this.#offset - 1);
        return render();
      }
    }

    switch (name) {
      case 'left':
        if (this.#offset > 0) this.#offset = previousOffset(line, this.#offset);
        else if (this.#row > 0) this.#offset = this.#lines[--this.#row].length;
        break;

      case 'right':
        if (this.#offset < line.length) this.#offset = nextOffset(line, this.#offset);
        else if (this.#row + 1 < this.#lines.length) {
          this.#row++;
          this.#offset = 0;
        }
        break;

      case 'up':
      case 'down':
        this.#goalColumn ??= columnAt(line, this.#offset);
        this.#row = clamp(this.#row + (name === 'up' ? -1 : 1), 0, this.#lines.length - 1);
        this.#offset = offsetAt(this.#lines[this.#row], this.#goalColumn);
        break;

      case 'home':
        this.#offset = 0;
        break;

      case 'end':
        this.#offset = line.length;
        break;

      case 'return':
        return; // Blessed also emits 'enter' for this key.

      case 'enter':
        this.insertText('\n');
        break;

      case 'backspace':
        if (this.#offset > 0) {
          const start = previousOffset(line, this.#offset);
          this.#lines[this.#row] = line.slice(0, start) + line.slice(this.#offset);
          this.#offset = start;
        } else if (this.#row > 0) {
          const previous = this.#lines[this.#row - 1];
          this.#lines.splice(this.#row - 1, 2, previous + line);
          this.#row--;
          this.#offset = previous.length;
        }
        break;

      case 'delete':
        if (this.#offset < line.length) {
          this.#lines[this.#row] = line.slice(0, this.#offset) + line.slice(nextOffset(line, this.#offset));
        } else if (this.#row + 1 < this.#lines.length) {
          this.#lines.splice(this.#row, 2, line + this.#lines[this.#row + 1]);
        }
        break;

      default: {
        const text = name === 'tab' ? (this.#settings.tabIndent ? '  ' : '') : ch;
        if (!text || /[\x00-\x1f\x7f]/.test(text)) return;
        this.insertText(text);
      }
    }
    if (name === 'backspace' || name === 'delete') this.#offset = snapOffset(this.#lines[this.#row], this.#offset);
    render();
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

  const settings = await loadSettings();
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
    startupWarning = 'Prebake unavailable. Check the file in F10 Setup.';
    live = await liveSettings({ ...settings, prebake: '' });
  }
  let browser = await launchBrowser(output);

  let screen, editor;
  const consoleLines = [];
  const maxConsoleLines = 500;
  let consoleTop = null;

  try {
    function appendConsoleMessage(message) {
      const newLines = stripVTControlCharacters(message).split(/\r\n?|\n/).slice(-maxConsoleLines);
      for (const line of newLines) {
        consoleLines.push(line.replace(/\t/g, '  ').replace(/[\x00-\x1f\x7f-\x9f]/g, ''));
      }
      const excess = consoleLines.length - maxConsoleLines;
      if (excess > 0) {
        consoleLines.splice(0, excess);
        if (consoleTop !== null) consoleTop = Math.max(0, consoleTop - excess);
      }
      screen?.render();
    }
    let playing = false, quitting = false, evalError = '';
    const callbacks = {
      onConsoleMessage: appendConsoleMessage,
      onAnalysis: updateAnalysis,
      onError(source, message) {
        if (source !== browser || quitting) return;
        evalError = message;
        screen?.render();
      },
      onPlaybackChange(source, started) {
        if (!screen || source !== browser) return;
        // A newer evaluation or restart may have overtaken the notification.
        run(async () => {
          if (source === browser && playing !== started) await refreshPlayback();
        });
      },
    };
    let strudel = await connectStrudel(browser, live, { ...callbacks, analysisHz: settings.analysisHz });
    let patternContext = await browser.newContext();
    screen = blessed.screen({
      fullUnicode: true, smartCSR: true, dockBorders: true, ignoreDockContrast: true, title: 'Strudel',
    });

    const footerRows = 2;
    const controlRows = 3;
    const minEditorRows = 5;

    // Draw horizontal rules in padding so side borders don't consume columns.
    function createPane(label, options, Box = blessed.box) {
      const pane = new Box({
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

    const editorPane = createPane(` ${file} `, { top: 0 }, EditorPane);
    const killBuffer = { text: '' };
    const editorOptions = { settings, killBuffer, onComplete: prefix => void openHelp(prefix) };
    editor = new TerminalEditor(editorPane, editorOptions, initial);
    let draft = { path: file, savedSource: editor.getText() };

    const controls = createPane(' Live controls ', { height: controlRows, keys: true, hidden: true });
    const analysis = createPane(' Analysis ', { hidden: true });
    const consolePane = createPane(' Console | PgUp/PgDn ', { height: settings.consoleRows + 2 });

    const views = [];
    const currentView = () => views.at(-1);
    const controlView = { box: controls, pane: controls, keepVisible: true };

    // Insertions need an editor. Playback and export can also use a selected
    // example, even when another view (such as live controls) has focus.
    function activeEditor() {
      return views.findLast(view => view.editor)?.editor ?? editor;
    }

    function activeSource() {
      for (let i = views.length - 1; i >= 0; i--) {
        const source = views[i].getSource?.();
        if (source !== undefined) return { source, subject: 'example' };
      }
      return { source: editor.getText(), subject: 'draft' };
    }

    function focusView() {
      const view = currentView();
      view?.box.setFront();
      (view?.pane ?? editorPane).focus();
    }

    function enterView(view) {
      views.push(view);
      view.box.show();
      focusView();
    }

    function disposeView(view) {
      if (!view.keepVisible) view.box.hide();
      view.dispose?.();
      view.menu = undefined;
    }

    function leaveView(view) {
      // Stopping playback can remove live controls from below another view.
      const index = views.indexOf(view);
      if (index < 0) return;
      views.splice(index, 1);
      disposeView(view);
      if (index === views.length) focusView();
      screen.render();
    }

    function returnToDraft() {
      while (views.length) disposeView(views.pop());
      focusView();
      screen.render();
    }

    function createPicker(cancel) {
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
        box, list, filter,
        get pane() { return picker.active?.pane ?? list; },
        get editor() { return picker.active?.editor; },
        open(state, label) {
          picker.menu = state;
          if (label) box.setLabel(label);
          enterView(picker);
          return picker.menu;
        },
        show(prompt, rows, index = 0) {
          filter.setText(prompt);
          list.setItems(rows);
          list.select(index);
          screen.render();
        },
        close() {
          leaveView(picker);
        },
      };
      list.on('cancel', () => {
        if (picker.menu.busy) return;
        if (cancel) cancel();
        else picker.close();
      });
      return picker;
    }

    const prefs = createPicker();
    const outputs = createPicker();
    const sounds = createPicker();
    const patterns = createPicker(cancelPatternPicker);
    const exit = createPicker();
    function exitPrompt() {
      const draftWarning = exit.menu.dirty ? 'Unsaved draft. ' : '';
      return draftWarning + (playing ? 'Quitting will stop playback.' : 'Quit Strudel?');
    }
    const exportBox = blessed.box({
      parent: screen, top: 0, left: 0, right: 0, bottom: footerRows,
      label: ' Export to WAV ', border: 'line', hidden: true, wrap: false, keys: true,
    });
    const exportView = { box: exportBox, pane: exportBox };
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

    let visibleConsoleRows = 0;
    let values = [], selected = 0, controlCursorX = 0;
    let lastStatus = `${startupWarning ?? 'Editing draft.'} F12 or Ctrl-Q to quit.`;
    let reference, referenceRequest;
    const fieldLabels = ['File', 'Start cycle', 'End cycle', 'Sample rate', 'Maximum polyphony', 'Multi Channel Orbits'];

    screen.on('prerender', () => {
      const liveRows = controls.hidden ? 0 : controlRows - 1;
      const consoleBorderRows = consolePane.iheight - 1;
      const space = screen.height - footerRows - liveRows - minEditorRows;
      const count = clamp(space - 1, 0, analysisLines.length);
      const analysisRows = count ? count + 1 : 0;
      const available = space - analysisRows - consoleBorderRows;
      visibleConsoleRows = settings.zen ? 0 : clamp(available, 0, settings.consoleRows);
      const consoleSpace = visibleConsoleRows ? visibleConsoleRows + consoleBorderRows : 0;
      analysis.bottom = footerRows + consoleSpace;
      if (count) {
        analysis.height = count + analysis.iheight;
        const text = analysisLines.slice(0, count).join('\n');
        if (analysis.content !== text) analysis.setText(text);
        analysis.show();
      } else {
        analysis.hide();
      }
      const paneBottom = analysis.bottom + analysisRows;
      editorPane.bottom = paneBottom + liveRows;
      controls.bottom = currentView() === controlView && views.length > 1 ? footerRows : paneBottom;

      if (visibleConsoleRows) {
        consolePane.show();
        consolePane.height = visibleConsoleRows + consolePane.iheight;
        const latest = Math.max(0, consoleLines.length - visibleConsoleRows);
        if (consoleTop !== null && consoleTop >= latest) consoleTop = null;
        const start = consoleTop ?? latest;
        const text = consoleLines.slice(start, start + visibleConsoleRows).join('\n');
        if (consolePane.content !== text) consolePane.setText(text);
      } else {
        consolePane.hide();
      }

      editor.paint();
      for (const view of views) view.paint?.();

      if (!controls.hidden) {
        const width = Math.max(1, controls.width - controls.iwidth);
        const strip = controlStrip(values, selected, width);
        controlCursorX = strip.cursorX;
        if (controls.getContent() !== strip.text) controls.setContent(strip.text);
      }
      const exportMenu = exportView.menu;
      if (exportMenu) {
        const { fields, index, offset } = exportMenu;
        exportBox.setText(fields.map((value, i) => {
          const label = `${fieldLabels[i]}: `;
          const width = Math.max(1, exportBox.width - exportBox.iwidth - label.length);
          const left = Math.max(0, (i === index ? offset : value.length) - width + 1);
          if (i === index) exportMenu.x = label.length + offset - left;
          return label + value.slice(left);
        }).join('\n'));
      }
      const exporting = currentView() === exportView;
      const error = evalError && playing ? `Still playing | ${evalError}` : evalError;
      status.setText((exporting && exportMenu.message) || error || lastStatus);
      status.style.fg = !exporting && evalError ? 'red' : 'white';
      footer.setContent(shortcuts());
    });

    function shortcuts() {
      const view = currentView();
      const f5 = playing ? 'F5 Reload' : 'F5 Play';
      if (view === exit) return exit.menu.busy
        ? ' Saving draft…'
        : ' ↑/↓ Select | Enter Confirm | F6 Stop | Esc Cancel';
      if (view === controlView) return ` ↑/↓ Select | ←/→ Adjust | ${f5} | F6 Stop | Esc Back`;
      if (view === outputs) return ' ↑/↓ Select | Enter Choose | Esc Back to Settings';
      if (view === prefs) return prefs.list.selected === 0
        ? ' Space Devices | ←/→ Change | ↑/↓ Field | Enter Save | Esc Cancel'
        : ' ↑/↓ Field | ←/→ or Space Change | Type value | Enter Save | Esc Cancel';
      if (view === sounds) {
        const preview = sounds.menu.view === 'sounds' ? ' | ←/→ Variant | Space Preview' : '';
        return ` Tab View | Filter${preview} | Enter Insert | F6 Stop | Esc`;
      }
      if (view === patterns) {
        const { busy, replacement, feed } = patterns.menu;
        if (busy) return ' F6 Stop';
        if (replacement) return ' ↑/↓ Select | Enter Confirm | F6 Stop | Esc';
        const paging = patternFeeds[feed] === 'Local' ? '' : ' | PgUp/PgDn Page';
        return ` Tab Feed | Type to filter | ↑/↓${paging} | Enter Open | F6 Stop | Esc`;
      }
      if (view?.shortcuts) return view.shortcuts(f5);
      if (view === exportView && view.menu.saving) return ' Saving WAV | F6 Stop playback';
      if (view === exportView) return view.menu.rendering
        ? ' Esc Cancel | F6 Stop playback'
        : ' Tab or ↑/↓ Field | Type to replace | Space Toggle | Enter Export | Esc Cancel';
      if (settings.zen) return '';
      return editor.hint() || shortcutLine(screen.width, !controls.hidden, f5);
    }

    screen.on('render', () => {
      let target = screen.focused;
      const view = currentView();
      if (view?.editor) return view.editor.placeCursor();
      if (target === editorPane) return editor.placeCursor();

      let x = 0, y = 0;
      if (target === controls && !controls.hidden) {
        x = controlCursorX;
      } else if (target === exportBox && exportView.menu) {
        x = exportView.menu.x;
        y = exportView.menu.index;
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

    async function refreshPlayback(index) {
      applyPlayback(await strudel.playback(), index);
    }

    function applyPlayback(state, index = selected) {
      if (state.playing !== playing) lastStatus = state.playing ? 'Playing.' : 'Stopped.';
      playing = state.playing;
      if (exit.menu && !exit.menu.busy) exit.filter.setText(exitPrompt());
      values = state.values;
      if (!playing) analysisLines = [];
      if (values.length) {
        selected = clamp(index, 0, values.length - 1);
        controls.show();
      } else {
        selected = 0;
        leaveView(controlView);
        controls.hide();
      }
      screen.render();
    }

    // Serialize browser actions. Callers capture the draft before queueing.
    let pending = Promise.resolve();
    function run(action) {
      if (quitting) return;
      pending = pending.then(action).catch(err => report(errorLine(err)));
    }

    await refreshPlayback();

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
        const repl = await connectStrudel(next, config, { ...callbacks, analysisHz: persist.analysisHz });
        const context = await next.newContext();
        const state = await repl.playback();
        await saveSettings(persist);
        const previous = browser;
        browser = next;
        strudel = repl;
        patternContext = context;
        for (const view of views) view.onRestart?.();
        output = device;
        live = config;
        evalError = '';
        applyPlayback(state);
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
        const text = String(value);
        if (key.name === 'backspace') menu.values[id] = text.slice(0, previousOffset(text, text.length));
        else if (key.name === 'delete') menu.values[id] = '';
        else if (ch && (typeof fallback === 'number' ? /^\d$/.test(ch) : !/[\x00-\x1f\x7f-\x9f]/.test(ch))) {
          menu.values[id] = (menu.editing === id ? text : '') + ch;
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
          // All open editors share the same validated settings.
          Object.assign(settings, candidate);
          prefs.close();
          report(restart ? 'Settings saved. F5 to resume playback.' : 'Settings saved.');
        } catch (err) {
          menu.busy = false;
          menu.editing = undefined;
          showSettings(`Cannot save. ${errorLine(err)}`);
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
      const { source, subject } = activeSource();
      exportView.menu = {
        source, fields: [path, '0', '1', '48000', '1024', 'On'],
        index: 0, offset: path.length, replace: true, message: `Export current ${subject}. End cycle is exclusive.`,
      };
      enterView(exportView);
      screen.render();
    }

    function closeExport(message) {
      leaveView(exportView);
      report(message);
    }

    async function submitExport(menu) {
      const source = menu.source;
      const fields = [...menu.fields];
      if (!source.trim()) return 'Nothing to export.';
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

      menu.rendering = new AbortController();
      menu.message = 'Rendering WAV…';
      screen.render();
      try {
        const path = await strudel.renderWav(source, fields, menu.rendering.signal, wav => {
          if (exportView.menu !== menu || quitting) return;
          menu.message = 'Saving WAV…';
          menu.saving = saveNewFile(fields[0], dest => copyFile(wav, dest, constants.COPYFILE_EXCL));
          screen.render();
          return menu.saving;
        });
        if (path && !quitting) closeExport(`Exported ${path}`);
      } catch (err) {
        return `Export failed. ${errorLine(err)}`;
      } finally {
        menu.saving = undefined;
        menu.rendering = undefined;
      }
    }

    exportBox.on('keypress', async (ch, key) => {
      const menu = exportView.menu;
      if (!menu || menu.saving) return;
      if (key.name === 'escape') {
        closeExport('Export cancelled.');
        menu.rendering?.abort();
        return;
      }
      if (menu.rendering || key.meta) return;
      const { fields, index, offset } = menu;
      const value = fields[index];
      if (key.name === 'enter') {
        menu.message = await submitExport(menu);
      } else if (['up', 'down', 'tab'].includes(key.name)) {
        const step = key.name === 'up' || key.shift ? -1 : 1;
        menu.index = (index + step + fields.length) % fields.length;
        menu.offset = fields[menu.index].length;
        menu.replace = true;
      } else if (index === fields.length - 1) {
        if (['space', 'left', 'right'].includes(key.name)) {
          fields[index] = value === 'On' ? 'Off' : 'On';
          menu.offset = fields[index].length;
        }
      } else {
        if (key.name === 'left') menu.offset = previousOffset(value, offset);
        else if (key.name === 'right') menu.offset = nextOffset(value, offset);
        else if (key.name === 'home') menu.offset = 0;
        else if (key.name === 'end') menu.offset = value.length;
        else if (key.name === 'backspace' && offset) {
          menu.offset = previousOffset(value, offset);
          fields[index] = value.slice(0, menu.offset) + value.slice(offset);
        } else if (key.name === 'delete') {
          fields[index] = value.slice(0, offset) + value.slice(nextOffset(value, offset));
        } else if (!key.ctrl && ch && !/[\x00-\x1f\x7f-\x9f]/.test(ch)) {
          fields[index] = menu.replace ? ch : value.slice(0, offset) + ch + value.slice(offset);
          menu.offset = menu.replace ? ch.length : offset + ch.length;
        } else return;
        menu.offset = snapOffset(fields[index], menu.offset);
        menu.replace = false;
      }
      if (!quitting) screen.render();
    });

    function onFilter(picker, accepts, refresh) {
      picker.list.on('keypress', (ch, key) => {
        const { menu } = picker;
        if (!menu || key.ctrl || key.meta || !accepts(menu, ch, key)) return;
        if (key.name === 'backspace') menu.query = menu.query.slice(0, previousOffset(menu.query, menu.query.length));
        else if (ch && !/[\x00-\x1f\x7f]/.test(ch)) menu.query += ch;
        else return;
        refresh();
      });
    }
    onFilter(patterns, menu => !menu.busy && !menu.replacement, showPatterns);
    onFilter(sounds, (_, ch, key) => key.name !== 'space', () => {
      sounds.menu.tabAnchor = undefined;
      filterSounds();
    });

    function bindPaging(list) {
      list.key(['pageup', 'pagedown'], (_, key) => {
        list.move(Math.max(1, list.height) * (key.name === 'pageup' ? -1 : 1));
        screen.render();
      });
    }
    bindPaging(sounds.list);
    for (const picker of [sounds, patterns]) {
      picker.list.key(['home', 'end'], (_, key) => {
        const { list, menu } = picker;
        if (menu.busy || menu.replacement || !menu.matches.length) return;
        list.select(key.name === 'home' ? 0 : menu.matches.length - 1);
        screen.render();
      });
    }
    screen.on('resize', () => {
      for (const view of views) view.resize?.();
    });

    function createReferencePicker(source) {
      const help = createPicker();
      help.isReference = true;
      bindPaging(help.list);

      // Each lookup owns its editors. Only the original parts are shared.
      const editors = new Map();
      const exampleCode = part => editors.get(part)?.editor.getText() ?? part?.code;
      let rows = [];
      const selectedRow = () => rows[help.list.selected];
      const getSource = () => exampleCode(help.active?.part ?? selectedRow()?.part);

      function copyExample() {
        const code = getSource();
        if (code === undefined) return;
        killBuffer.text = code;
        report('Example copied. Ctrl-Y to yank.');
      }

      function createExample({ part, row, offset }) {
        const pane = new EditorPane({
          parent: help.box, top: 1, left: 0, right: 0, bottom: 0, hidden: true, wrap: false,
        });
        const editor = new TerminalEditor(pane, editorOptions, part.code, { row, offset, top: help.list.childBase });
        pane.key('M-w', copyExample);
        pane.key('escape', stopEditing);
        return { part, pane, editor };
      }

      function startEditing(location) {
        const { part } = location;
        if (!editors.has(part)) editors.set(part, createExample(location));
        help.active = editors.get(part);
        help.filter.setText(`${help.menu.entry.names[0]} | Editing example ${part.number}`);
        help.list.hide();
        help.pane.show();
        help.pane.focus();
        refresh();
      }

      function stopEditing() {
        const { pane, part, editor } = help.active;
        help.active = undefined;
        pane.hide();
        help.list.show();
        help.list.focus();
        refresh(0, { part, ...editor.cursor() });
      }

      function refresh(index = 0, anchor) {
        const { menu, active } = help;
        if (!menu.entry) {
          rows = [];
          menu.matches = matchReference(reference ?? [], menu.query, Boolean(menu.prefix));
          const names = menu.matches.map(entry => entry.names.join(', '));
          if (!names.length) names.push(menu.message || 'No matching functions.');
          return help.show(`Filter: ${menu.query}`, names, index);
        }

        const width = Math.max(1, help.list.width - 1);
        rows = referenceRows(menu.entry, width, exampleCode);
        const lines = rows.map(item => item.text);
        if (active) {
          // The editor draws its own code between the read-only rows.
          const start = rows.findIndex(item => item.part === active.part && item.row === 0);
          const end = rows.findLastIndex(item => item.part === active.part);
          active.context = { width, before: lines.slice(0, start), after: lines.slice(end + 1) };
          return screen.render();
        }
        if (anchor?.part) index = referenceIndex(rows, anchor);
        help.show('Function details', lines, index);
      }

      help.getSource = getSource;
      help.refresh = refresh;
      help.paint = () => help.active?.editor.paint(help.active.context);
      help.resize = () => {
        if (help.menu.entry) refresh(help.list.selected, selectedRow());
      };
      help.dispose = () => {
        for (const { editor } of editors.values()) editor.destroy();
        help.box.destroy();
      };
      help.shortcuts = f5 => {
        if (help.editor) {
          return help.editor.hint() || (screen.width < 78
            ? ` Alt-W Copy  ${f5}  F6 Stop  Esc Back`
            : ` F1 Help | F2 Sounds | F4 Sliders | ${f5} | F6 Stop | Alt-W Copy | Esc Back`);
        }
        if (selectedRow()?.part) return screen.width < 75
          ? ` Enter Edit  Alt-W Copy  ${f5}  F6 Stop`
          : ` ↑/↓ | Enter Edit | Alt-W Copy | ${f5} | F6 Stop | Tab Index | Esc`;
        if (help.menu.prefix) return ' Type to filter | ↑/↓ Select | Enter Complete | Esc Cancel';
        return help.menu.entry
          ? ' ↑/↓ Line | PgUp/PgDn Page | Tab Index | F6 Stop | Esc Close'
          : ' Type to filter | ↑/↓ Select | Enter Read | F6 Stop | Esc Close';
      };

      help.list.key('M-w', copyExample);
      onFilter(help, (menu, ch, key) => !menu.entry && (key.name === 'backspace' || /^[\w$]$/.test(ch)), refresh);
      help.list.on('select', (_, index) => {
        const { menu } = help;
        if (menu.entry) {
          if (rows[index]?.part) startEditing(rows[index]);
          return;
        }
        const entry = menu.matches?.[index];
        if (!entry) return;
        if (!menu.prefix) {
          menu.entry = entry;
          return refresh();
        }
        source.completeWord(entry.names[0]);
        help.close();
      });
      help.list.key('tab', () => {
        const { menu } = help;
        if (!menu.entry) return;
        const index = (menu.matches ?? reference).indexOf(menu.entry);
        menu.entry = undefined;
        refresh(index);
      });
      return help;
    }

    async function openHelp(prefix = '') {
      const source = activeEditor();
      const word = source.wordAtCursor();
      const help = createReferencePicker(source);
      const menu = help.open({ prefix, query: prefix }, prefix ? ' Complete function ' : ' Function reference ');
      if (!reference) {
        menu.message = 'Loading reference from strudel.cc…';
        help.refresh();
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
      if (!menu.prefix && !menu.query) {
        menu.entry = reference?.find(entry => entry.names.includes(word));
      }
      help.refresh();
    }

    function soundToken(name) {
      const { variant } = sounds.menu.catalog.previews.get(name);
      return variant === undefined ? name : `${name}:${variant}`;
    }

    function soundRow(name) {
      const { count } = sounds.menu.catalog.previews.get(name);
      return count > 1 ? `${soundToken(name)} (${count})` : name;
    }

    function filterSounds(anchor) {
      const { menu } = sounds;
      const banks = menu.view === 'banks';
      const names = menu.catalog?.[menu.view] ?? [];
      const kind = banks ? 'drum banks' : 'sounds';
      const query = menu.query.toLowerCase();
      menu.matches = names.filter(name => name.toLowerCase().includes(query));
      const emptyMessage = menu.loadMessage || (names.length
        ? `No matching ${kind}.` : `No ${kind} are available.`);
      const tabs = banks ? 'Sounds | [Drum banks]' : '[Sounds] | Drum banks';
      const destination = menu.target === editor ? 'draft' : 'example';
      sounds.box.setLabel(` Insert into ${destination} | ${tabs} `);
      const index = anchor ? menu.matches.findIndex(name => name.localeCompare(anchor) >= 0) : 0;
      const rows = banks ? menu.matches : menu.matches.map(soundRow);
      sounds.show(`Filter: ${menu.query}`, rows.length ? rows : [emptyMessage], index < 0 ? rows.length - 1 : index);
    }

    function openSounds() {
      sounds.open({ view: 'sounds', query: '', target: activeEditor() });
      loadSounds();
    }

    sounds.onRestart = loadSounds;
    function loadSounds() {
      const { menu } = sounds;
      const anchor = menu.matches?.[sounds.list.selected];
      menu.catalog = undefined;
      menu.tabAnchor = undefined;
      menu.loadMessage = 'Loading sounds from strudel.cc…';
      filterSounds();
      run(async () => {
        if (sounds.menu !== menu) return;
        try {
          menu.catalog = await strudel.soundCatalog();
          menu.loadMessage = '';
        } catch {
          menu.loadMessage = 'Could not load sounds from strudel.cc. Reopen to retry.';
        }
        if (sounds.menu === menu) filterSounds(anchor);
      });
    }

    sounds.list.key(['left', 'right'], (_, key) => {
      const { menu, list } = sounds;
      const name = menu.matches[list.selected];
      if (menu.view !== 'sounds' || !name) return;
      const preview = menu.catalog.previews.get(name);
      const { count, variant = 0 } = preview;
      if (count < 2) return;
      const step = key.name === 'left' ? -1 : 1;
      preview.variant = (variant + step + count) % count;
      list.setItem(list.selected, soundRow(name));
      screen.render();
    });
    sounds.list.key('space', () => {
      const { menu } = sounds;
      const name = menu.matches[sounds.list.selected];
      if (menu.view !== 'sounds' || !name || menu.previewing) return;
      const preview = { ...menu.catalog.previews.get(name) };
      menu.previewing = true;
      run(async () => {
        try {
          if (sounds.menu === menu) await strudel.previewSound(name, preview);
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
      const { menu } = sounds;
      menu.target.insertText(menu.view === 'sounds' ? soundToken(name) : name);
      sounds.close();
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
      menu.request = undefined;
      if (result) {
        menu.entries = result.entries;
        menu.hasNext = result.hasNext;
        menu.message = '';
      } else {
        menu.message = local ? 'Could not read this directory.' : 'Could not load web patterns. Reopen to retry.';
      }
      showPatterns();
    }

    patterns.onRestart = () => {
      const { menu } = patterns;
      menu.readPage = webPatterns(patternContext);
      if (menu.request && patternFeeds[menu.feed] !== 'Local') void loadPatternPage(menu.page);
    };

    function openPatterns() {
      patterns.open({ feed: 0, query: '', readPage: webPatterns(patternContext) });
      void loadPatternPage(0);
    }

    function playSource(source) {
      run(async () => {
        await strudel.play(source);
        await refreshPlayback();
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
      // Opening a new draft ends the navigation history of the old draft.
      returnToDraft();
      if (settings.patternAutoStart) playSource(editor.getText());
    }

    function cancelPatternPicker() {
      const { menu } = patterns;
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

    function openControls() {
      const previous = currentView();
      const pane = screen.focused;
      run(async () => {
        await refreshPlayback();
        if (controls.hidden || currentView() !== previous || screen.focused !== pane || views.includes(controlView)) return;
        enterView(controlView);
        report('Adjusting live controls.');
      });
    }

    controls.key('escape', () => {
      leaveView(controlView);
      report(activeEditor() === editor ? 'Editing draft.' : 'Editing example.');
    });
    controls.key(['up', 'down'], (_, key) => run(() =>
      refreshPlayback(selected + (key.name === 'up' ? -1 : 1))
    ));
    controls.key(['left', 'right'], (_, key) => run(async () => {
      if (!playing) return;
      await strudel.nudge(selected, key.name === 'left' ? 'ArrowLeft' : 'ArrowRight');
      await refreshPlayback();
    }));

    for (const pane of [editorPane, controls]) {
      pane.key(['pageup', 'pagedown'], (_, key) => {
        if (!visibleConsoleRows) return;
        const latest = Math.max(0, consoleLines.length - visibleConsoleRows);
        const step = key.name === 'pageup' ? -visibleConsoleRows : visibleConsoleRows;
        const start = clamp((consoleTop ?? latest) + step, 0, latest);
        consoleTop = start === latest ? null : start;
        screen.render();
      });
      pane.key('C-s', () => {
        if (activeEditor() !== editor) return;
        const target = draft;
        const source = editor.getText();
        run(() => saveDraft(target, source));
      });
    }
    screen.key(['f1', 'f2', 'f4', 'f7', 'f8', 'f10'], (_, key) => {
      const view = currentView();
      if (exit.menu || view?.menu?.busy) return;
      switch (key.name) {
        case 'f1':
          if (!view?.isReference || view.editor) void openHelp();
          break;
        case 'f2': if (!sounds.menu) openSounds(); break;
        case 'f4': if (!views.includes(controlView)) openControls(); break;
        case 'f7': if (!patterns.menu) openPatterns(); break;
        case 'f8': if (!exportView.menu) openExport(); break;
        case 'f10': if (!prefs.menu) openSettings(); break;
      }
    });
    screen.key('f5', () => {
      const view = currentView();
      const source = !view || view === controlView ? activeSource().source : view.getSource?.();
      if (source !== undefined) playSource(source);
    });
    screen.key('f6', () => run(async () => {
      const stopped = await strudel.stop();
      await refreshPlayback();
      report(stopped ? 'Stopped.' : 'Already stopped.');
    }));

    await new Promise(quit => {
      function finish() {
        quitting = true;
        quit();
      }

      screen.key(['f12', 'C-q'], () => run(async () => {
        if (exit.menu || quitting) return;
        // Check after any queued evaluation or save. If the REPL is
        // unreachable, still let the user confirm and quit.
        let unavailable = false;
        try {
          await refreshPlayback();
        } catch {
          unavailable = true;
        }
        const dirty = editor.getText() !== draft.savedSource;
        if (!dirty && !playing && !unavailable) return finish();
        const choices = dirty ? ['Save and quit', 'Discard and quit', 'Cancel'] : ['Quit', 'Cancel'];
        exit.open({ dirty, choices }, ' Quit Strudel? ');
        exit.show(unavailable ? 'Playback state unavailable.' : exitPrompt(), choices);
      }));

      exit.list.on('select', (_, index) => {
        const menu = exit.menu;
        if (menu.busy) return;
        if (index === menu.choices.length - 1) return exit.close();
        if (!menu.dirty || index === 1) return finish();
        menu.busy = true;
        exit.show('Saving draft…', []);
        run(async () => {
          try {
            await saveDraft(draft, editor.getText());
            finish();
          } catch (err) {
            menu.busy = false;
            exit.show(`Save failed. ${errorLine(err)}`, menu.choices);
          }
        });
      });

      editorPane.focus();
      screen.render();
    });

    await pending;
    await exportView.menu?.saving;
  } finally {
    editor?.destroy();
    screen?.destroy();
    await browser.close();
  }
}

await main();
