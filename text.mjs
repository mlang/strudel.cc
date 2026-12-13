import blessed from 'blessed';

// Offsets count UTF-16 code units in the source line. Columns and widths
// count terminal cells. Both offsets and columns start at zero.
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const ascii = /^[\x20-\x7e]*$/;
const tab = '    '; // Match Blessed's default expansion, including in reference examples.

// Keep offsets in the original string. Only the text sent to the terminal is
// expanded and composed, so saving and evaluating preserve the source.
export function displayText(text) {
  return text.replaceAll('\t', tab).normalize('NFC');
}

export function cells(text) {
  return blessed.unicode.strWidth(displayText(text));
}

export function previousOffset(line, offset) {
  if (!offset) return 0;
  return graphemes.segment(line).containing(offset - 1).index;
}

export function nextOffset(line, offset) {
  if (offset >= line.length) return line.length;
  const { index, segment } = graphemes.segment(line).containing(offset);
  return index + segment.length;
}

// Return the first grapheme boundary at or after offset.
// Joining lines or deleting text can create a new grapheme across the edit.
export function snapOffset(line, offset) {
  return offset ? nextOffset(line, offset - 1) : 0;
}

export function columnAt(line, offset) {
  return cells(line.slice(0, offset));
}

// A column inside a wide character or tab maps to its start.
export function offsetAt(line, column) {
  for (const { index, segment } of graphemes.segment(line)) {
    column -= cells(segment);
    if (column < 0) return index;
  }
  return line.length;
}

// A cut through a wide character leaves blank cells at the left edge.
export function windowText(line, left, width) {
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
export function wrapLine(line, width) {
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
