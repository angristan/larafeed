import {
    type AssertionKind,
    type AstNode,
    type CharacterMatcher,
    foldCase,
    PatternParser,
    PatternSyntaxError,
    type SimpleMatcher,
} from './filter-pattern';

const MAX_NFA_STATES = 1024;

type NfaState =
    | {
          readonly kind: 'character';
          readonly matcher: CharacterMatcher;
          out: number | null;
      }
    | {
          readonly kind: 'assertion';
          readonly assertion: AssertionKind;
          out: number | null;
      }
    | { readonly kind: 'epsilon'; out: number | null }
    | { readonly kind: 'split'; out: number | null; out1: number | null }
    | { readonly kind: 'match' };

export interface SafePattern {
    readonly states: readonly NfaState[];
    readonly start: number;
}

type Patch = readonly [state: number, field: 'out' | 'out1'];

interface Fragment {
    readonly start: number;
    readonly outs: readonly Patch[];
}

class NfaBuilder {
    readonly states: NfaState[] = [];

    compile(node: AstNode): SafePattern {
        const fragment = this.compileNode(node);
        const match = this.add({ kind: 'match' });
        this.patch(fragment.outs, match);
        return { states: this.states, start: fragment.start };
    }

    private compileNode(node: AstNode): Fragment {
        switch (node.kind) {
            case 'empty': {
                const state = this.add({ kind: 'epsilon', out: null });
                return { start: state, outs: [[state, 'out']] };
            }
            case 'character': {
                const state = this.add({
                    kind: 'character',
                    matcher: node.matcher,
                    out: null,
                });
                return { start: state, outs: [[state, 'out']] };
            }
            case 'assertion': {
                const state = this.add({
                    kind: 'assertion',
                    assertion: node.assertion,
                    out: null,
                });
                return { start: state, outs: [[state, 'out']] };
            }
            case 'sequence': {
                let result = this.compileNode({ kind: 'empty' });
                for (const child of node.nodes) {
                    result = this.concatenate(result, this.compileNode(child));
                }
                return result;
            }
            case 'alternation': {
                let result = this.compileNode(node.nodes[0]);
                for (const child of node.nodes.slice(1)) {
                    const right = this.compileNode(child);
                    const split = this.add({
                        kind: 'split',
                        out: result.start,
                        out1: right.start,
                    });
                    result = {
                        start: split,
                        outs: [...result.outs, ...right.outs],
                    };
                }
                return result;
            }
            case 'repeat':
                return this.compileRepeat(node);
        }
    }

    private compileRepeat(
        node: Extract<AstNode, { kind: 'repeat' }>,
    ): Fragment {
        let result = this.compileNode({ kind: 'empty' });
        for (let count = 0; count < node.minimum; count += 1) {
            result = this.concatenate(result, this.compileNode(node.node));
        }

        if (node.maximum === null) {
            const repeated = this.compileNode(node.node);
            const split = this.add({
                kind: 'split',
                out: repeated.start,
                out1: null,
            });
            this.patch(repeated.outs, split);
            return this.concatenate(result, {
                start: split,
                outs: [[split, 'out1']],
            });
        }

        for (let count = node.minimum; count < node.maximum; count += 1) {
            const optional = this.compileNode(node.node);
            const split = this.add({
                kind: 'split',
                out: optional.start,
                out1: null,
            });
            result = this.concatenate(result, {
                start: split,
                outs: [...optional.outs, [split, 'out1']],
            });
        }
        return result;
    }

    private concatenate(left: Fragment, right: Fragment): Fragment {
        this.patch(left.outs, right.start);
        return { start: left.start, outs: right.outs };
    }

    private add(state: NfaState): number {
        if (this.states.length >= MAX_NFA_STATES)
            throw new PatternSyntaxError();
        this.states.push(state);
        return this.states.length - 1;
    }

    private patch(patches: readonly Patch[], target: number): void {
        for (const [index, field] of patches) {
            const state = this.states[index];
            if (field === 'out1') {
                if (state.kind !== 'split') throw new PatternSyntaxError();
                state.out1 = target;
            } else {
                if (state.kind === 'match') throw new PatternSyntaxError();
                state.out = target;
            }
        }
    }
}

export const compileSafePattern = (pattern: string): SafePattern | null => {
    try {
        return new NfaBuilder().compile(new PatternParser(pattern).parse());
    } catch {
        return null;
    }
};

const isAsciiWordCharacter = (character: string | undefined): boolean =>
    character !== undefined &&
    ((character >= 'a' && character <= 'z') ||
        (character >= 'A' && character <= 'Z') ||
        (character >= '0' && character <= '9') ||
        character === '_');

const isWhitespaceCharacter = (character: string): boolean => {
    const codePoint = character.codePointAt(0);
    return (
        codePoint !== undefined &&
        ((codePoint >= 0x0009 && codePoint <= 0x000d) ||
            codePoint === 0x0020 ||
            codePoint === 0x00a0 ||
            codePoint === 0x1680 ||
            (codePoint >= 0x2000 && codePoint <= 0x200a) ||
            codePoint === 0x2028 ||
            codePoint === 0x2029 ||
            codePoint === 0x202f ||
            codePoint === 0x205f ||
            codePoint === 0x3000 ||
            codePoint === 0xfeff)
    );
};

const matchesSimpleMatcher = (
    matcher: SimpleMatcher,
    character: string,
    foldedCharacter: string,
): boolean => {
    if (matcher.kind === 'literal') return foldedCharacter === matcher.value;
    if (matcher.kind === 'range') {
        const foldedCharacters = Array.from(foldedCharacter);
        const codePoint = foldedCharacters[0]?.codePointAt(0);
        return (
            foldedCharacters.length === 1 &&
            codePoint !== undefined &&
            codePoint >= matcher.minimum &&
            codePoint <= matcher.maximum
        );
    }

    let matched: boolean;
    if (matcher.kind === 'digit') {
        matched = character >= '0' && character <= '9';
    } else if (matcher.kind === 'word') {
        matched = isAsciiWordCharacter(character);
    } else {
        matched = isWhitespaceCharacter(character);
    }
    return matcher.negated ? !matched : matched;
};

const isLineTerminator = (character: string): boolean =>
    character === '\n' ||
    character === '\r' ||
    character === '\u2028' ||
    character === '\u2029';

const matchesCharacter = (
    matcher: CharacterMatcher,
    character: string,
    foldedCharacter: string,
): boolean => {
    if (matcher.kind === 'any') return !isLineTerminator(character);
    if (matcher.kind === 'class') {
        const matched = matcher.terms.some((term) =>
            matchesSimpleMatcher(term, character, foldedCharacter),
        );
        return matcher.negated ? !matched : matched;
    }
    return matchesSimpleMatcher(matcher, character, foldedCharacter);
};

const assertionMatches = (
    assertion: AssertionKind,
    position: number,
    characters: readonly string[],
): boolean => {
    if (assertion === 'start') return position === 0;
    if (assertion === 'end') return position === characters.length;
    const boundary =
        isAsciiWordCharacter(characters[position - 1]) !==
        isAsciiWordCharacter(characters[position]);
    return assertion === 'word-boundary' ? boundary : !boundary;
};

export interface PatternInput {
    readonly characters: readonly string[];
    readonly foldedCharacters: readonly string[];
}

export const patternInput = (value: string): PatternInput => {
    const characters = Array.from(value);
    return { characters, foldedCharacters: characters.map(foldCase) };
};

// Thompson-NFA simulation visits each compiled state at most once per input
// position. Ambiguous alternatives never cause recursive backtracking.
export const matchesSafePattern = (
    pattern: SafePattern,
    { characters, foldedCharacters }: PatternInput,
): boolean => {
    const marks = new Uint32Array(pattern.states.length);
    let generation = 0;
    let carry: number[] = [];

    for (let position = 0; position <= characters.length; position += 1) {
        generation += 1;
        const stack = [pattern.start, ...carry];
        const consuming: number[] = [];
        let accepted = false;

        while (stack.length > 0) {
            const stateIndex = stack.pop();
            if (stateIndex === undefined || marks[stateIndex] === generation) {
                continue;
            }
            marks[stateIndex] = generation;
            const state = pattern.states[stateIndex];
            if (state.kind === 'match') {
                accepted = true;
            } else if (state.kind === 'character') {
                consuming.push(stateIndex);
            } else if (state.kind === 'split') {
                if (state.out !== null) stack.push(state.out);
                if (state.out1 !== null) stack.push(state.out1);
            } else if (state.kind === 'epsilon') {
                if (state.out !== null) stack.push(state.out);
            } else if (
                assertionMatches(state.assertion, position, characters) &&
                state.out !== null
            ) {
                stack.push(state.out);
            }
        }

        if (accepted) return true;
        if (position === characters.length) return false;

        carry = [];
        for (const stateIndex of consuming) {
            const state = pattern.states[stateIndex];
            if (
                state.kind === 'character' &&
                state.out !== null &&
                matchesCharacter(
                    state.matcher,
                    characters[position],
                    foldedCharacters[position],
                )
            ) {
                carry.push(state.out);
            }
        }
    }
    return false;
};
