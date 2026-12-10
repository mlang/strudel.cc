const clamp = (value, min, max) => Math.max(min, Math.min(value, max));

const defaultOptions = {
  lineNumbers: false,
  closeBrackets: false,
  tabIndent: true,
  wrap: false,
  highlight: false,
  matching: false,
  complete: true,
};

const pairs = new Map([ ['(', ')'], ['[', ']'], ['{', '}'] ]);

// Return logical coordinates, even when the matching bracket is off screen.
export function bracketHint(lines, row, col) {
  const brackets = '()[]{}';
  const line = lines[row];

  let index = brackets.indexOf(line[col]);
  if (index < 0) index = brackets.indexOf(line[--col]);
  if (index < 0) return '';

  const from = brackets[index];
  const to = brackets[index ^ 1];
  const step = index % 2 ? -1 : 1;
  let depth = 0;

  for (; row >= 0 && row < lines.length; row += step) {
    for (; col >= 0 && col < lines[row].length; col += step) {
      const ch = lines[row][col];
      if (ch === from) depth++;
      if (ch === to && --depth === 0) {
        return `Matching ${to} at line ${row + 1}, column ${col + 1}.`;
      }
    }
    col = step > 0 ? 0 : (lines[row - 1]?.length ?? 0) - 1;
  }

  return `Unmatched ${from}`;
}

// No Blessed dependency here: the view can be tested with ordinary strings.
export function editorView(lines, row, col, width, height, options, top, left) {
  const gutter = options.lineNumbers ? String(lines.length).length + 1 : 0;
  width = Math.max(1, width - gutter);
  height = Math.max(1, height);

  const wrap = options.wrap;
  left = wrap ? 0 : Math.max(col - width + 1, Math.min(left, col));

  const span = i => {
    if (!wrap) return 1;
    const length = i === row ? Math.max(lines[i].length, col + 1) : lines[i].length;
    return Math.max(1, Math.ceil(length / width));
  };

  let cursor = row;
  if (wrap) {
    cursor = Math.floor(col / width);
    for (let i = 0; i < row; i++) cursor += span(i);
  }

  top = Math.max(cursor - height + 1, Math.min(top, cursor));
  let first = wrap ? 0 : top;
  let offset = 0;

  if (wrap) {
    offset = top;
    while (offset >= span(first)) offset -= span(first++);
  }

  const rows = [];
  for (let i = first; i < lines.length && rows.length < height; i++) {
    for (; offset < span(i) && rows.length < height; offset++) {
      const start = left + offset * width;
      const number = gutter ? (offset ? '' : String(i + 1)).padStart(gutter - 1) + ' ' : '';
      const text = number + lines[i].slice(start, start + width);
      rows.push(options.highlight && i === row ? '\x1b[7m' + text + '\x1b[27m' : text);
    }
    offset = 0;
  }

  return {
    top,
    left,
    x: gutter + (wrap ? col % width : col - left),
    y: cursor - top,
    text: rows.join('\n'),
  };
}

export class TerminalEditor {
  #pane;
  #options = { ...defaultOptions };
  #onComplete;
  #lines = [''];
  #row = 0;
  #col = 0;
  #goalCol = null;
  #top = 0;
  #left = 0;
  #view;
  #mark = null;
  #killBuffer = '';
  #lastWasKill = false;

  constructor(pane, { text = '', settings = {}, onComplete } = {}) {
    this.#pane = pane;
    this.#onComplete = onComplete;
    this.setOptions(settings);
    this.setText(text);
    pane.on('keypress', this.#onKeypress);
  }

  // The caller owns the pane and screen, so don't destroy either here.
  destroy() {
    this.#pane.removeListener('keypress', this.#onKeypress);
  }

  setOptions(settings) {
    for (const key of Object.keys(defaultOptions)) {
      if (Object.hasOwn(settings, key)) this.#options[key] = settings[key];
    }
  }

  getText() {
    return this.#lines.join('\n');
  }

  setText(text) {
    this.#lines = text.replace(/\r\n/g, '\n').split('\n');
    this.#row = this.#col = this.#top = this.#left = 0;
    this.#goalCol = null;
    this.#view = undefined;
    this.#mark = null;
    this.#lastWasKill = false;
  }

  // Programmatic edits don't render: the caller may also be closing a picker
  // or updating a label before the next screen.render().
  insertText(text) {
    this.#mark = null;
    this.#lastWasKill = false;
    const line = this.#lines[this.#row];
    const before = line.slice(0, this.#col);
    const after = line.slice(this.#col);
    const parts = text.replace(/\r\n/g, '\n').split('\n');

    if (parts.length === 1) {
      this.#lines[this.#row] = before + parts[0] + after;
      this.#col += parts[0].length;
    } else {
      const last = parts.pop();
      parts[0] = before + parts[0];
      this.#lines.splice(this.#row, 1, ...parts, last + after);
      this.#row += parts.length;
      this.#col = last.length;
    }
    this.#goalCol = null;
  }

  // Treat the position just after a word as belonging to that word, too.
  #wordRange() {
    const line = this.#lines[this.#row];
    const left = line.slice(0, this.#col).match(/[\w$]+$/)?.[0] ?? '';
    const right = line.slice(this.#col).match(/^[\w$]+/)?.[0] ?? '';
    return { left, right };
  }

  wordAtCursor() {
    const { left, right } = this.#wordRange();
    return left + right;
  }

  completeWord(name) {
    const { left, right } = this.#wordRange();
    const line = this.#lines[this.#row];
    const start = this.#col - left.length;
    const end = this.#col + right.length;
    this.#lines[this.#row] = line.slice(0, start) + line.slice(end);
    this.#col = start;
    this.insertText(name);
  }

  matchingHint() {
    return this.#options.matching ? bracketHint(this.#lines, this.#row, this.#col) : '';
  }

  // Call after layout in the screen's prerender handler.
  paint() {
    const pane = this.#pane;
    this.#view = editorView(
      this.#lines, this.#row, this.#col,
      pane.width - pane.iwidth, pane.height - pane.iheight,
      this.#options, this.#top, this.#left,
    );
    this.#top = this.#view.top;
    this.#left = this.#view.left;
    if (pane.content !== this.#view.text) pane.setContent(this.#view.text);
  }

  // Call after painting, only when the editor owns focus.
  placeCursor() {
    const pane = this.#pane;
    const { program } = pane.screen;
    if (!pane.lpos || !this.#view) {
      program.hideCursor();
      return;
    }
    program.cup(
      pane.lpos.yi + pane.itop + this.#view.y,
      pane.lpos.xi + pane.ileft + this.#view.x,
    );
    program.showCursor();
  }

  markHint() {
    if (!this.#mark) return '';
    return `Mark at line ${this.#mark.row + 1}, column ${this.#mark.col + 1}. Ctrl-W cuts the region.`;
  }

  #kill(row, col) {
    const backward = row < this.#row || (row === this.#row && col < this.#col);
    if (backward) {
      [this.#row, row] = [row, this.#row];
      [this.#col, col] = [col, this.#col];
    }
    this.#mark = null;
    const lines = this.#lines.slice(this.#row, row + 1);
    const before = lines[0].slice(0, this.#col);
    const after = lines.at(-1).slice(col);
    lines[lines.length - 1] = lines.at(-1).slice(0, col);
    lines[0] = lines[0].slice(this.#col);
    const text = lines.join('\n');
    if (!text) return;

    this.#lines.splice(this.#row, lines.length, before + after);
    const previous = this.#lastWasKill ? this.#killBuffer : '';
    this.#killBuffer = backward ? text + previous : previous + text;
    this.#lastWasKill = true;
  }

  #killWord() {
    for (let row = this.#row; row < this.#lines.length; row++) {
      const start = row === this.#row ? this.#col : 0;
      const word = this.#lines[row].slice(start).match(/[\w$]+/);
      if (word) return this.#kill(row, start + word.index + word[0].length);
    }
    this.#kill(this.#lines.length - 1, this.#lines.at(-1).length);
  }

  #onKeypress = (ch, key) => {
    if (!key) return;
    const line = this.#lines[this.#row];
    const render = () => this.#pane.screen.render();
    let name = key.name;
    if (name !== 'up' && name !== 'down') this.#goalCol = null;

    if (key.ctrl && !key.meta && name === 'k') {
      if (this.#col < line.length) this.#kill(this.#row, line.length);
      else if (this.#row + 1 < this.#lines.length) this.#kill(this.#row + 1, 0);
      return render();
    }
    if (key.meta && !key.ctrl && !key.shift && name === 'd') {
      this.#killWord();
      return render();
    }
    if (key.ctrl && !key.meta && name === 'w' && this.#mark) {
      this.#kill(this.#mark.row, this.#mark.col);
      return render();
    }

    this.#lastWasKill = false;
    // Blessed reports the NUL sent by Ctrl-Space as Ctrl-backtick.
    if (key.sequence === '\x00') {
      this.#mark = { row: this.#row, col: this.#col };
      return render();
    }
    if (key.meta) return;
    if (key.ctrl) {
      if (name === 'y' && this.#killBuffer) {
        this.insertText(this.#killBuffer);
        return render();
      }
      if (name !== 'd') return;
      name = 'delete';
    }
    if (name === 'pageup' || name === 'pagedown') return;
    if (name === 'delete' || name === 'backspace') this.#mark = null;

    if (name === 'tab' && this.#options.complete && this.#onComplete) {
      const { left } = this.#wordRange();
      if (left) {
        this.#onComplete(left);
        return;
      }
    }

    if (this.#options.closeBrackets) {
      if (pairs.has(ch)) {
        this.insertText(ch + pairs.get(ch));
        this.#col--;
        return render();
      }
      if (ch && ')]}'.includes(ch) && line[this.#col] === ch) {
        this.#col++;
        return render();
      }
      const previous = line[this.#col - 1];
      if (name === 'backspace' && pairs.has(previous) && pairs.get(previous) === line[this.#col]) {
        this.#lines[this.#row] = line.slice(0, this.#col - 1) + line.slice(this.#col + 1);
        this.#col--;
        return render();
      }
    }

    switch (name) {
      case 'left':
        if (this.#col > 0) this.#col--;
        else if (this.#row > 0) this.#col = this.#lines[--this.#row].length;
        break;

      case 'right':
        if (this.#col < line.length) this.#col++;
        else if (this.#row + 1 < this.#lines.length) {
          this.#row++;
          this.#col = 0;
        }
        break;

      case 'up':
      case 'down':
        this.#goalCol ??= this.#col;
        this.#row = clamp(this.#row + (name === 'up' ? -1 : 1), 0, this.#lines.length - 1);
        this.#col = Math.min(this.#goalCol, this.#lines[this.#row].length);
        break;

      case 'home':
        this.#col = 0;
        break;

      case 'end':
        this.#col = line.length;
        break;

      case 'return':
        return; // Blessed also emits 'enter' for this key.

      case 'enter':
        this.insertText('\n');
        break;

      case 'backspace':
        if (this.#col > 0) {
          this.#lines[this.#row] = line.slice(0, this.#col - 1) + line.slice(this.#col);
          this.#col--;
        } else if (this.#row > 0) {
          const previous = this.#lines[this.#row - 1];
          this.#lines.splice(this.#row - 1, 2, previous + line);
          this.#row--;
          this.#col = previous.length;
        }
        break;

      case 'delete':
        if (this.#col < line.length) {
          this.#lines[this.#row] = line.slice(0, this.#col) + line.slice(this.#col + 1);
        } else if (this.#row + 1 < this.#lines.length) {
          this.#lines.splice(this.#row, 2, line + this.#lines[this.#row + 1]);
        }
        break;

      default: {
        const text = name === 'tab' ? (this.#options.tabIndent ? '  ' : '') : ch;
        if (!text || /[\x00-\x1f\x7f]/.test(text)) return;
        this.insertText(text);
      }
    }
    render();
  };
}
