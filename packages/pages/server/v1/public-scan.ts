// Reads one text file in pieces of 64 KiB, with a pause between two. No tree is ever built.
import { setImmediate as nextTurn } from 'node:timers/promises';
import { Token, Tokenizer, TokenizerMode, type TokenHandler } from 'parse5';

const PIECE = 64 * 1024;
/** Longer than any match of a pattern: a match cut by the end of a piece is read again with the next one. */
const OVERLAP = 2048;
/** What a pattern may look at before its match. */
const BEFORE = 64;
const maxAttributes = 1000;

/** A tag with too many attributes, or a name without end. */
export class OversizedTagError extends Error {
  readonly line: number;
  constructor(line: number) {
    super('Oversized tag');
    this.line = line;
  }
}

export type Patterns<Finding> = readonly (readonly [pattern: RegExp, finding: Finding])[];

/** Applies global patterns to a text that arrives in parts. `line` is only computed on demand. */
export function createTextScan<Finding>(patterns: Patterns<Finding>, found: (finding: Finding, line: () => number) => void) {
  let text = '';
  let unread = 0;
  let marks: [offset: number, line: number][] = [];
  const lineAt = (index: number) => {
    const [offset, line] = marks.findLast(([start]) => start <= index) ?? [0, 1];
    return line + text.slice(offset, index).split('\n').length - 1;
  };
  function read(until: number) {
    for (const [pattern, finding] of patterns) {
      pattern.lastIndex = unread;
      for (let match = pattern.exec(text); match && match.index < until; match = pattern.exec(text)) {
        const { index } = match;
        found(finding, () => lineAt(index));
      }
    }
    const from = Math.max(0, until - BEFORE);
    const line = lineAt(from);
    marks = [[0, line], ...marks.filter(([offset]) => offset > from).map(([offset, at]): [number, number] => [offset - from, at])];
    text = text.slice(from);
    unread = until - from;
  }
  return {
    add(part: string, line: number) {
      marks.push([text.length, line]);
      text += part;
      while (text.length - unread >= PIECE + OVERLAP) read(unread + PIECE);
    },
    /** What follows is another text: no match goes from one to the other. */
    separate() { text += '\n\0\n'; },
    end() {
      text += '\n';
      read(text.length);
    },
  };
}

/** A text that is not HTML. */
export async function readText(text: string, scan: Pick<ReturnType<typeof createTextScan>, 'add'>, line = 1) {
  for (let at = 0; at < text.length; at += PIECE) {
    const part = text.slice(at, at + PIECE);
    scan.add(part, line);
    line += part.split('\n').length - 1;
    if (at + PIECE < text.length) await nextTurn();
  }
}

/** parse5 grows each value by one character at a time: long ones are set aside between two pieces. */
export class PieceTokenizer extends Tokenizer {
  aside: string[] = [];
  attributes = 0;

  protected override _createAttr(first: string) {
    this.restore();
    this.attributes += 1;
    if (this.attributes > maxAttributes) throw new OversizedTagError(this.preprocessor.line);
    super._createAttr(first);
  }

  protected override prepareToken(token: Token.Token) {
    this.restore();
    this.attributes = 0;
    super.prepareToken(token);
  }

  restore() {
    if (!this.aside.length) return;
    const start = this.aside.join('');
    this.aside = [];
    if (this.currentToken?.type === Token.TokenType.COMMENT) this.currentToken.data = start + this.currentToken.data;
    else this.currentAttr.value = start + this.currentAttr.value;
  }

  betweenPieces() {
    this._emitCurrentCharacterToken(null);
    this.currentLocation = this.getCurrentLocation(0);
    const token = this.currentToken;
    if (!token) return;
    if (token.type === Token.TokenType.COMMENT) {
      this.aside.push(token.data);
      token.data = '';
    } else if (token.type === Token.TokenType.START_TAG || token.type === Token.TokenType.END_TAG) {
      if (Math.max(token.tagName.length, this.currentAttr.name.length) > PIECE) throw new OversizedTagError(this.preprocessor.line);
      this.aside.push(this.currentAttr.value);
      this.currentAttr.value = '';
    } else if (token.type === Token.TokenType.DOCTYPE &&
        Math.max(token.name?.length ?? 0, token.publicId?.length ?? 0, token.systemId?.length ?? 0) > PIECE) {
      throw new OversizedTagError(this.preprocessor.line);
    }
  }
}

const textModes = new Map([['script', TokenizerMode.SCRIPT_DATA], ['style', TokenizerMode.RAWTEXT], ['xmp', TokenizerMode.RAWTEXT],
  ['iframe', TokenizerMode.RAWTEXT], ['noembed', TokenizerMode.RAWTEXT], ['noframes', TokenizerMode.RAWTEXT],
  ['title', TokenizerMode.RCDATA], ['textarea', TokenizerMode.RCDATA], ['plaintext', TokenizerMode.PLAINTEXT]]);

export type MarkupReader = {
  tag(name: string, attributes: ReadonlyMap<string, string>, line: number): void;
  /** `inside`: the element whose content is plain text (`script`, `style`…), or nothing for the text of the page. */
  text(inside: string | undefined, text: string, line: number): void;
  /** The end of such an element. */
  close(inside: string): void;
  /** A text that some browsers' state would read as HTML. */
  again(html: string, line: number): void;
  /** A script whose end depends on the state of the browser. */
  unclear(line: number): void;
};

/** Each tag and each text of a markup file, in order. `xml`: the rules of XML for the content of the elements. */
export async function readMarkup(html: string, reader: MarkupReader, { xml = false, line: first = 1 } = {}) {
  let depth = 0;
  // Inside SVG and MathML the content of `style` or `title` is made of tags. Where one ends depends on the tree, which is
  // not built: from the first one on, the texts and the comments are read as HTML too.
  let foreign = xml;
  let inside: { name: string; line: number; parts?: string[] } | undefined;
  const lineOf = ({ location }: Token.Token) => (location?.startLine ?? 1) + first - 1;
  const nameOf = ({ tagName }: Token.TagToken) => tagName.slice(tagName.lastIndexOf(':') + 1).toLowerCase();
  const text = (token: Token.CharacterToken) => {
    inside?.parts?.push(token.chars);
    reader.text(inside?.name, token.chars, lineOf(token));
  };
  const close = () => {
    if (!inside) return;
    reader.close(inside.name);
    if (inside.parts?.some((part) => part.includes('<'))) reader.again(inside.parts.join(''), inside.line);
    inside = undefined;
  };
  const handler: TokenHandler = {
    onParseError: null, onDoctype() {}, onNullCharacter() {}, onCharacter: text, onWhitespaceCharacter: text, onEof: close,
    onComment(token) { if (foreign && !xml) reader.again(token.data, lineOf(token)); },
    onStartTag(token) {
      const [name, line] = [nameOf(token), lineOf(token)];
      reader.tag(name, new Map(token.attrs.map((entry) => [entry.name.toLowerCase(), entry.value])), line);
      if (name === 'svg' || name === 'math') {
        foreign = true;
        if (!token.selfClosing) depth += 1;
      }
      const mode = textModes.get(name);
      if (mode === undefined) return;
      close();
      const tags = xml || depth > 0;
      if (tags && token.selfClosing) {
        if (name === 'script' && !xml) reader.unclear(line);
        return;
      }
      inside = { name, line, ...(foreign && !xml && { parts: [] }) };
      if (!tags) tokenizer.state = mode;
    },
    onEndTag(token) {
      const name = nameOf(token);
      if (name === inside?.name) close();
      if ((name === 'svg' || name === 'math') && depth) depth -= 1;
    },
  };
  const tokenizer = new PieceTokenizer({ sourceCodeLocationInfo: true }, handler);
  tokenizer.inForeignNode = xml;
  for (let at = 0; at < html.length; at += PIECE) {
    tokenizer.write(html.slice(at, at + PIECE), at + PIECE >= html.length);
    tokenizer.betweenPieces();
    if (at + PIECE < html.length) await nextTurn();
  }
}
