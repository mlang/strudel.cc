import blessed from 'blessed';
import { cells, columnAt, nextOffset, offsetAt, previousOffset, snapOffset, windowText, wrapLine } from './text.mjs';

const clamp = (value, min, max) => Math.max(min, Math.min(value, max));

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
export class EditorPane extends blessed.box {
  _wrapContent(content, width) {
    return super._wrapContent(content, Math.max(width, content.length));
  }
}

export class TerminalEditor {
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
