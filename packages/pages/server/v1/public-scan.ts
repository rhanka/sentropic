// Reads one text file in pieces of 64 KiB, with a pause between two. No tree is ever built.
import { setImmediate as nextTurn } from 'node:timers/promises';
import { Token, Tokenizer, TokenizerMode, type TokenHandler } from 'parse5';

const PIECE = 64 * 1024;
/** Longer than any match of a pattern: a match cut by the end of a piece is read again with the next one. */
const OVERLAP = 2048;
/** What a pattern may look at before its match. */
const BEFORE = 192;
const maxAttributes = 1000;
const maxHeld = 2 * PIECE;
const rasterData = /^data:image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon);base64,/i;

/** Markup exceeds a limit on a tag, value or text held for a second reading. */
export class OversizedTagError extends Error {
  readonly line: number;
  constructor(line: number) {
    super('Markup exceeds a scanning limit');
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
    separate() {
      text += '\n\0\n';
      if (text.length - unread >= PIECE + OVERLAP) read(unread + PIECE);
    },
    end() {
      text += '\n';
      read(text.length);
    },
  };
}

/** A text that is not HTML. */
export async function readText(text: string, scan: Pick<ReturnType<typeof createTextScan>, 'add'>, line = 1, signal?: AbortSignal) {
  for (let at = 0; at < text.length; at += PIECE) {
    signal?.throwIfAborted();
    const part = text.slice(at, at + PIECE);
    scan.add(part, line);
    line += part.split('\n').length - 1;
    if (at + PIECE < text.length) await nextTurn();
  }
}

/** parse5 grows each value by one character at a time: long ones are set aside between two pieces. */
export class PieceTokenizer extends Tokenizer {
  private aside: string[] = [];
  private held = 0;
  private attributes = 0;
  keepComments = false;
  inputLength = 0;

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
    const token = this.currentToken;
    const value = token?.type === Token.TokenType.COMMENT ? token.data : this.attributes ? this.currentAttr.value : '';
    this.checkHeld(value);
    if (!this.aside.length) return;
    const text = this.aside.join('') + value;
    this.aside = [];
    this.held = 0;
    if (token?.type === Token.TokenType.COMMENT) token.data = text;
    else this.currentAttr.value = text;
  }

  private checkHeld(part: string) {
    if (this.held + part.length <= maxHeld) return;
    const token = this.currentToken;
    // An inline raster image can use the file budget. Other attribute values keep the markup limit.
    if (token?.type === Token.TokenType.START_TAG && token.tagName === 'img' && this.currentAttr.name === 'src' &&
        this.held + part.length <= this.inputLength) {
      const prefix = this.aside.slice(0, 2).map((piece) => piece.slice(0, 40)).join('') + part.slice(0, 40);
      if (rasterData.test(prefix)) return;
    }
    throw new OversizedTagError(this.preprocessor.line);
  }

  private hold(part: string) {
    if (!part) return;
    this.checkHeld(part);
    this.held += part.length;
    this.aside.push(part);
  }

  betweenPieces() {
    this._emitCurrentCharacterToken(null);
    this.currentLocation = this.getCurrentLocation(0);
    const token = this.currentToken;
    if (!token) return;
    if (token.type === Token.TokenType.COMMENT) {
      if (this.keepComments) this.hold(token.data);
      token.data = '';
    } else if (token.type === Token.TokenType.START_TAG || token.type === Token.TokenType.END_TAG) {
      if (Math.max(token.tagName.length, this.attributes ? this.currentAttr.name.length : 0) > PIECE) throw new OversizedTagError(this.preprocessor.line);
      if (this.attributes) {
        this.hold(this.currentAttr.value);
        this.currentAttr.value = '';
      }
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
export async function readMarkup(html: string, reader: MarkupReader, { xml = false, line: first = 1, signal }: {
  xml?: boolean; line?: number; signal?: AbortSignal;
} = {}) {
  let depth = 0;
  // In foreign elements some text and comments also need to be considered as markup.
  let inside: { name: string; line: number; parts?: string[]; held: number } | undefined;
  const lineOf = ({ location }: Token.Token) => (location?.startLine ?? 1) + first - 1;
  const nameOf = ({ tagName }: Token.TagToken) => tagName.slice(tagName.lastIndexOf(':') + 1).toLowerCase();
  const text = (token: Token.CharacterToken) => {
    if (inside?.parts) {
      inside.held += token.chars.length;
      if (inside.held > maxHeld || inside.parts.length >= maxHeld / 16) throw new OversizedTagError(inside.line - first + 1);
      inside.parts.push(token.chars);
    }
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
    onComment(token) { if (tokenizer.keepComments) reader.again(token.data, lineOf(token)); },
    onStartTag(token) {
      const [name, line] = [nameOf(token), lineOf(token)];
      reader.tag(name, new Map(token.attrs.map((entry) => [entry.name.toLowerCase(), entry.value])), line);
      if ((name === 'svg' || name === 'math') && !token.selfClosing) {
        depth += 1;
        tokenizer.keepComments = !xml;
      }
      const mode = textModes.get(name);
      if (mode === undefined) return;
      close();
      const tags = xml || depth > 0;
      if (tags && token.selfClosing) {
        if (name === 'script' && !xml) reader.unclear(line);
        return;
      }
      inside = { name, line, held: 0, ...(tokenizer.keepComments && { parts: [] }) };
      if (!tags) tokenizer.state = mode;
    },
    onEndTag(token) {
      const name = nameOf(token);
      if (name === inside?.name) close();
      if ((name === 'svg' || name === 'math') && depth) {
        depth -= 1;
        tokenizer.keepComments = !xml && depth > 0;
      }
    },
  };
  const tokenizer = new PieceTokenizer({ sourceCodeLocationInfo: true }, handler);
  tokenizer.inputLength = html.length;
  tokenizer.inForeignNode = xml;
  for (let at = 0; at < html.length; at += PIECE) {
    signal?.throwIfAborted();
    try {
      tokenizer.write(html.slice(at, at + PIECE), at + PIECE >= html.length);
      tokenizer.betweenPieces();
    } catch (cause) {
      if (cause instanceof OversizedTagError && first !== 1) throw new OversizedTagError(cause.line + first - 1);
      throw cause;
    }
    if (at + PIECE < html.length) await nextTurn();
  }
}
