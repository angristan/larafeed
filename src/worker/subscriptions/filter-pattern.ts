const MAX_REPEAT_COUNT = 256;

export type AssertionKind =
    | 'start'
    | 'end'
    | 'word-boundary'
    | 'not-word-boundary';

export type SimpleMatcher =
    | { readonly kind: 'literal'; readonly value: string }
    | {
          readonly kind: 'range';
          readonly minimum: number;
          readonly maximum: number;
      }
    | {
          readonly kind: 'digit' | 'word' | 'space';
          readonly negated: boolean;
      };

export type CharacterMatcher =
    | SimpleMatcher
    | { readonly kind: 'any' }
    | {
          readonly kind: 'class';
          readonly negated: boolean;
          readonly terms: readonly SimpleMatcher[];
      };

export type AstNode =
    | { readonly kind: 'empty' }
    | { readonly kind: 'character'; readonly matcher: CharacterMatcher }
    | { readonly kind: 'assertion'; readonly assertion: AssertionKind }
    | { readonly kind: 'sequence'; readonly nodes: readonly AstNode[] }
    | { readonly kind: 'alternation'; readonly nodes: readonly AstNode[] }
    | {
          readonly kind: 'repeat';
          readonly node: AstNode;
          readonly minimum: number;
          readonly maximum: number | null;
      };

export const foldCase = (value: string): string => value.toLowerCase();

export class PatternSyntaxError extends Error {}

interface Quantifier {
    readonly minimum: number;
    readonly maximum: number | null;
}

const QUANTIFIERS: ReadonlyMap<string, Quantifier> = new Map([
    ['?', { minimum: 0, maximum: 1 }],
    ['*', { minimum: 0, maximum: null }],
    ['+', { minimum: 1, maximum: null }],
]);

const ESCAPED_CHARACTERS: ReadonlyMap<string, string> = new Map([
    ['n', '\n'],
    ['r', '\r'],
    ['t', '\t'],
    ['f', '\f'],
    ['v', '\v'],
]);

export class PatternParser {
    private readonly characters: readonly string[];
    private index = 0;

    constructor(pattern: string) {
        this.characters = Array.from(pattern);
    }

    parse(): AstNode {
        const result = this.parseAlternation();
        if (!this.atEnd()) throw new PatternSyntaxError();
        return result;
    }

    private parseAlternation(): AstNode {
        const alternatives = [this.parseSequence()];
        while (this.current() === '|') {
            this.index += 1;
            alternatives.push(this.parseSequence());
        }
        return alternatives.length === 1
            ? alternatives[0]
            : { kind: 'alternation', nodes: alternatives };
    }

    private parseSequence(): AstNode {
        const nodes: AstNode[] = [];
        while (
            !this.atEnd() &&
            this.current() !== ')' &&
            this.current() !== '|'
        ) {
            nodes.push(this.parseRepeatedAtom());
        }
        if (nodes.length === 0) return { kind: 'empty' };
        return nodes.length === 1 ? nodes[0] : { kind: 'sequence', nodes };
    }

    private parseRepeatedAtom(): AstNode {
        const { node, quantifiable } = this.parseAtom();
        const character = this.current() ?? '';
        let quantifier = QUANTIFIERS.get(character);
        if (quantifier !== undefined) {
            this.index += 1;
        } else if (character === '{') {
            quantifier = this.parseBoundedQuantifier();
        }

        if (quantifier === undefined) return node;
        if (!quantifiable) throw new PatternSyntaxError();
        const { minimum, maximum } = quantifier;
        if (this.current() === '?') this.index += 1; // Greediness does not affect existence.
        if (
            minimum > MAX_REPEAT_COUNT ||
            (maximum !== null && maximum > MAX_REPEAT_COUNT)
        ) {
            throw new PatternSyntaxError();
        }
        return { kind: 'repeat', node, minimum, maximum };
    }

    private parseAtom(): {
        readonly node: AstNode;
        readonly quantifiable: boolean;
    } {
        const character = this.current();
        if (character === undefined) throw new PatternSyntaxError();
        this.index += 1;

        if (character === '^') {
            return {
                node: { kind: 'assertion', assertion: 'start' },
                quantifiable: false,
            };
        }
        if (character === '$') {
            return {
                node: { kind: 'assertion', assertion: 'end' },
                quantifiable: false,
            };
        }
        if (character === '.') {
            return {
                node: { kind: 'character', matcher: { kind: 'any' } },
                quantifiable: true,
            };
        }
        if (character === '[') {
            return {
                node: {
                    kind: 'character',
                    matcher: this.parseCharacterClass(),
                },
                quantifiable: true,
            };
        }
        if (character === '(') {
            if (this.current() === '?') {
                this.index += 1;
                if (this.current() !== ':') throw new PatternSyntaxError();
                this.index += 1;
            }
            const node = this.parseAlternation();
            if (this.current() !== ')') throw new PatternSyntaxError();
            this.index += 1;
            return { node, quantifiable: true };
        }
        if (character === '\\') {
            const escaped = this.parseEscape(false);
            if ('assertion' in escaped) {
                return {
                    node: { kind: 'assertion', assertion: escaped.assertion },
                    quantifiable: false,
                };
            }
            return {
                node: { kind: 'character', matcher: escaped },
                quantifiable: true,
            };
        }
        if ('?*+{})]'.includes(character)) throw new PatternSyntaxError();
        return {
            node: {
                kind: 'character',
                matcher: { kind: 'literal', value: foldCase(character) },
            },
            quantifiable: true,
        };
    }

    private parseBoundedQuantifier(): Quantifier {
        this.index += 1;
        const minimum = this.parseDecimal();
        if (minimum === null) throw new PatternSyntaxError();
        if (this.current() === '}') {
            this.index += 1;
            return { minimum, maximum: minimum };
        }
        if (this.current() !== ',') throw new PatternSyntaxError();
        this.index += 1;
        const maximum = this.parseDecimal();
        if (this.current() !== '}') throw new PatternSyntaxError();
        this.index += 1;
        if (maximum !== null && maximum < minimum)
            throw new PatternSyntaxError();
        return { minimum, maximum };
    }

    private parseDecimal(): number | null {
        const start = this.index;
        let result = 0;
        while (this.isAsciiDigit(this.current())) {
            result = result * 10 + Number(this.current());
            if (!Number.isSafeInteger(result)) throw new PatternSyntaxError();
            this.index += 1;
        }
        return this.index === start ? null : result;
    }

    private parseCharacterClass(): CharacterMatcher {
        let negated = false;
        if (this.current() === '^') {
            negated = true;
            this.index += 1;
        }

        const terms: SimpleMatcher[] = [];
        while (this.current() !== ']') {
            if (this.atEnd()) throw new PatternSyntaxError();
            const left = this.parseClassTerm();
            if (this.current() === '-' && this.peek() !== ']') {
                this.index += 1;
                const right = this.parseClassTerm();
                if (left.kind !== 'literal' || right.kind !== 'literal') {
                    throw new PatternSyntaxError();
                }
                const minimum = this.singleCodePoint(left.value);
                const maximum = this.singleCodePoint(right.value);
                if (minimum > maximum) throw new PatternSyntaxError();
                terms.push({ kind: 'range', minimum, maximum });
            } else {
                terms.push(left);
            }
        }
        this.index += 1;
        return { kind: 'class', negated, terms };
    }

    private parseClassTerm(): SimpleMatcher {
        const character = this.current();
        if (character === undefined || character === ']') {
            throw new PatternSyntaxError();
        }
        this.index += 1;
        if (character === '\\') {
            const escaped = this.parseEscape(true);
            if (
                'assertion' in escaped ||
                escaped.kind === 'any' ||
                escaped.kind === 'class'
            ) {
                throw new PatternSyntaxError();
            }
            return escaped;
        }
        return { kind: 'literal', value: foldCase(character) };
    }

    private parseEscape(
        inCharacterClass: boolean,
    ): CharacterMatcher | { readonly assertion: AssertionKind } {
        const character = this.current();
        if (character === undefined) throw new PatternSyntaxError();
        this.index += 1;

        if (!inCharacterClass && (character === 'b' || character === 'B')) {
            return {
                assertion:
                    character === 'b' ? 'word-boundary' : 'not-word-boundary',
            };
        }
        if (inCharacterClass && character === 'b') {
            return { kind: 'literal', value: '\b' };
        }
        if (character === 'd' || character === 'D') {
            return { kind: 'digit', negated: character === 'D' };
        }
        if (character === 'w' || character === 'W') {
            return { kind: 'word', negated: character === 'W' };
        }
        if (character === 's' || character === 'S') {
            return { kind: 'space', negated: character === 'S' };
        }

        const escapedCharacter = ESCAPED_CHARACTERS.get(character);
        if (escapedCharacter !== undefined) {
            return { kind: 'literal', value: escapedCharacter };
        }
        if (character === '0') {
            if (this.isAsciiDigit(this.current()))
                throw new PatternSyntaxError();
            return { kind: 'literal', value: '\0' };
        }
        if (character === 'x') {
            return {
                kind: 'literal',
                value: foldCase(this.parseHexCharacter(2)),
            };
        }
        if (character === 'u') {
            return {
                kind: 'literal',
                value: foldCase(this.parseUnicodeEscape()),
            };
        }

        const escapable = inCharacterClass
            ? '^$\\.*+?()[]{}|/-'
            : '^$\\.*+?()[]{}|/';
        if (escapable.includes(character)) {
            return { kind: 'literal', value: foldCase(character) };
        }
        throw new PatternSyntaxError();
    }

    private parseHexCharacter(length: number): string {
        let hexadecimal = '';
        for (let index = 0; index < length; index += 1) {
            const character = this.current();
            if (character === undefined || !this.isHexDigit(character)) {
                throw new PatternSyntaxError();
            }
            hexadecimal += character;
            this.index += 1;
        }
        return String.fromCodePoint(Number.parseInt(hexadecimal, 16));
    }

    private parseUnicodeEscape(): string {
        if (this.current() !== '{') return this.parseHexCharacter(4);
        this.index += 1;
        let hexadecimal = '';
        while (this.current() !== '}') {
            const character = this.current();
            if (
                character === undefined ||
                hexadecimal.length >= 6 ||
                !this.isHexDigit(character)
            ) {
                throw new PatternSyntaxError();
            }
            hexadecimal += character;
            this.index += 1;
        }
        if (hexadecimal.length === 0) throw new PatternSyntaxError();
        this.index += 1;
        const codePoint = Number.parseInt(hexadecimal, 16);
        if (codePoint > 0x10ffff) throw new PatternSyntaxError();
        return String.fromCodePoint(codePoint);
    }

    private singleCodePoint(value: string): number {
        const characters = Array.from(value);
        if (characters.length !== 1) throw new PatternSyntaxError();
        const codePoint = characters[0].codePointAt(0);
        if (codePoint === undefined) throw new PatternSyntaxError();
        return codePoint;
    }

    private isAsciiDigit(character: string | undefined): character is string {
        return character !== undefined && character >= '0' && character <= '9';
    }

    private isHexDigit(character: string): boolean {
        const folded = foldCase(character);
        return this.isAsciiDigit(character) || (folded >= 'a' && folded <= 'f');
    }

    private current(): string | undefined {
        return this.characters[this.index];
    }

    private peek(): string | undefined {
        return this.characters[this.index + 1];
    }

    private atEnd(): boolean {
        return this.index >= this.characters.length;
    }
}
