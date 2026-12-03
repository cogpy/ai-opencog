// *****************************************************************************
// Copyright (C) 2024 Eclipse Foundation and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// This Source Code may also be made available under the following Secondary
// Licenses when the conditions for such availability set forth in the Eclipse
// Public License v. 2.0 are satisfied: GNU General Public License, version 2
// with the GNU Classpath Exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Measurements of JavaScript / TypeScript source text.
 *
 * These are the figures the code-analysis agents report. They are computed
 * from the text by a lexer that knows strings, comments and braces; there is no
 * full parse, so they are the standard textbook approximations (McCabe
 * complexity by counting decision points, Halstead volume by counting operators
 * and operands), not a compiler's view. Every figure is derived from the input:
 * the same source always gives the same result.
 */

export interface FunctionMetrics {
    name: string;
    line: number;
    /** Lines from the opening to the closing brace. */
    length: number;
    parameters: number;
    /** McCabe cyclomatic complexity: decision points + 1. */
    complexity: number;
    maxNesting: number;
}

export interface Finding {
    kind: 'security' | 'performance';
    rule: string;
    severity: 'low' | 'medium' | 'high';
    line: number;
    message: string;
}

export interface CodeMetrics {
    lines: number;
    codeLines: number;
    commentLines: number;
    /** Comment lines per line of code or comment. */
    commentRatio: number;
    functions: FunctionMetrics[];
    classes: number;
    /** Decision points in the whole file, plus one. */
    cyclomaticComplexity: number;
    averageFunctionComplexity: number;
    maxNesting: number;
    longLines: number;
    /** Share of meaningful code lines that repeat an earlier one. */
    duplicateLineRatio: number;
    halsteadVolume: number;
    /** 0-100, the Visual Studio normalisation of the SEI maintainability index. */
    maintainabilityIndex: number;
    naming: {
        identifiers: number;
        /** The convention most declared identifiers follow. */
        dominantConvention: string;
        /** Share of declared identifiers that follow the convention of their kind. */
        consistency: number;
        /** Share of declared identifiers longer than two characters. */
        descriptive: number;
    };
    imports: {
        total: number;
        relative: number;
        external: number;
        /** Relative imports that climb two or more directories. */
        deepRelative: number;
        sources: string[];
    };
    findings: Finding[];
}

const KEYWORDS = new Set(('break case catch class const continue debugger default delete do else enum export extends false finally for function ' +
    'if implements import in instanceof interface let new null package private protected public return static super switch this throw true try typeof ' +
    'var void while with yield async await of as from get set type readonly declare namespace abstract undefined any number string boolean never unknown object').split(' '));

/**
 * The source with the contents of strings and comments replaced by spaces, so
 * that braces and keywords inside them are not mistaken for code. Line breaks
 * and offsets are preserved. Also reports which lines carry a comment.
 */
export function stripLiterals(source: string): { code: string; commentLines: Set<number> } {
    const out: string[] = [];
    const commentLines = new Set<number>();
    let line = 1;
    let i = 0;
    const blank = (ch: string) => ch === '\n' ? '\n' : ' ';
    while (i < source.length) {
        const ch = source[i], next = source[i + 1];
        if (ch === '/' && next === '/') {
            commentLines.add(line);
            while (i < source.length && source[i] !== '\n') { out.push(' '); i++; }
        } else if (ch === '/' && next === '*') {
            commentLines.add(line);
            out.push('  ');
            i += 2;
            while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
                if (source[i] === '\n') { line++; commentLines.add(line); }
                out.push(blank(source[i]));
                i++;
            }
            out.push('  ');
            i += 2;
        } else if (ch === '"' || ch === '\'' || ch === '`') {
            out.push(ch);
            i++;
            while (i < source.length && source[i] !== ch) {
                if (source[i] === '\\') { out.push(' '); i++; }
                if (source[i] === '\n') { line++; }
                out.push(blank(source[i] ?? ' '));
                i++;
                if (ch !== '`' && source[i - 1] === '\n') { break; } // an unterminated string ends with its line
            }
            if (source[i] === ch) { out.push(ch); i++; }
        } else {
            if (ch === '\n') { line++; }
            out.push(ch);
            i++;
        }
    }
    return { code: out.join(''), commentLines };
}

function lineOf(text: string, index: number): number {
    let line = 1;
    for (let i = 0; i < index && i < text.length; i++) {
        if (text.charCodeAt(i) === 10) { line++; }
    }
    return line;
}

function matchingBrace(code: string, open: number): number {
    let depth = 0;
    for (let i = open; i < code.length; i++) {
        if (code[i] === '{') { depth++; }
        else if (code[i] === '}' && --depth === 0) { return i; }
    }
    return code.length - 1;
}

const DECISIONS = /\b(?:if|for|while|case|catch)\b|&&|\|\||\?\?|\?(?!\.|:)/g;

function decisionPoints(code: string): number {
    return (code.match(DECISIONS) || []).length;
}

function maxDepth(code: string): number {
    let depth = 0, max = 0;
    for (const ch of code) {
        if (ch === '{') { max = Math.max(max, ++depth); }
        else if (ch === '}') { depth = Math.max(0, depth - 1); }
    }
    return max;
}

function findFunctions(code: string): FunctionMetrics[] {
    const functions: FunctionMetrics[] = [];
    const starts: Array<{ name: string; index: number; params: string }> = [];
    const patterns: RegExp[] = [
        /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)?\s*\(([^)]*)\)[^{;]*\{/g,
        /(?:^|[;{}\n])\s*(?:(?:public|private|protected|static|async|override|readonly)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>(]*>)?\(([^)]*)\)\s*(?::[^{;=]+)?\{/g,
        /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*(?::[^=]+)?=>\s*\{/g
    ];
    const seen = new Set<number>();
    for (const pattern of patterns) {
        let m: RegExpExecArray | null;
        while ((m = pattern.exec(code)) !== null) {
            const brace = m.index + m[0].length - 1;
            const name = m[1] || 'anonymous';
            if (seen.has(brace) || ['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'do', 'else', 'try'].includes(name)) {
                continue;
            }
            seen.add(brace);
            starts.push({ name, index: brace, params: m[2] ?? m[3] ?? '' });
        }
    }
    for (const start of starts.sort((a, b) => a.index - b.index)) {
        const end = matchingBrace(code, start.index);
        const body = code.slice(start.index, end + 1);
        functions.push({
            name: start.name,
            line: lineOf(code, start.index),
            length: body.split('\n').length,
            parameters: start.params.trim() ? start.params.split(',').filter(p => p.trim()).length : 0,
            complexity: decisionPoints(body) + 1,
            maxNesting: Math.max(0, maxDepth(body) - 1)
        });
    }
    return functions;
}

function convention(name: string): string {
    if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/.test(name) && name.length > 1) { return 'UPPER_SNAKE'; }
    if (/^[A-Z][A-Za-z0-9]*$/.test(name)) { return 'PascalCase'; }
    if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(name)) { return 'snake_case'; }
    if (/^_?[a-z$][A-Za-z0-9$]*$/.test(name)) { return 'camelCase'; }
    return 'other';
}

function namingMetrics(code: string): CodeMetrics['naming'] {
    const values: Array<{ name: string; kind: 'value' | 'type' }> = [];
    let m: RegExpExecArray | null;
    const valueDeclaration = /\b(?:const|let|var|function)\s+\*?\s*([A-Za-z_$][\w$]*)/g;
    while ((m = valueDeclaration.exec(code)) !== null) { values.push({ name: m[1], kind: 'value' }); }
    const typeDeclaration = /\b(?:class|interface|enum|type)\s+([A-Za-z_$][\w$]*)/g;
    while ((m = typeDeclaration.exec(code)) !== null) { values.push({ name: m[1], kind: 'type' }); }
    if (values.length === 0) {
        return { identifiers: 0, dominantConvention: 'none', consistency: 1, descriptive: 1 };
    }
    const counts = new Map<string, number>();
    for (const v of values.filter(x => x.kind === 'value')) {
        const c = convention(v.name);
        counts.set(c, (counts.get(c) || 0) + 1);
    }
    // Constants in UPPER_SNAKE and component or class-like values in PascalCase are conventional alongside either style.
    const styles = ['camelCase', 'snake_case'].sort((a, b) => (counts.get(b) || 0) - (counts.get(a) || 0));
    const dominant = (counts.get(styles[0]) || 0) > 0 ? styles[0] : 'camelCase';
    const consistent = values.filter(v => {
        const c = convention(v.name);
        return v.kind === 'type' ? c === 'PascalCase' : (c === dominant || c === 'UPPER_SNAKE' || c === 'PascalCase');
    }).length;
    return {
        identifiers: values.length,
        dominantConvention: dominant,
        consistency: consistent / values.length,
        descriptive: values.filter(v => v.name.length > 2).length / values.length
    };
}

function halsteadVolume(code: string): number {
    const operators = code.match(/===|!==|==|!=|<=|>=|=>|&&|\|\||\?\?|\+\+|--|[-+*/%=<>!&|^~?:.,;(){}\[\]]/g) || [];
    const words = code.match(/[A-Za-z_$][\w$]*|\d+(?:\.\d+)?|["'`]/g) || [];
    const operatorTokens = [...operators, ...words.filter(w => KEYWORDS.has(w))];
    const operandTokens = words.filter(w => !KEYWORDS.has(w));
    const vocabulary = new Set(operatorTokens).size + new Set(operandTokens).size;
    const length = operatorTokens.length + operandTokens.length;
    return vocabulary > 1 ? length * Math.log2(vocabulary) : 0;
}

interface Rule {
    kind: Finding['kind'];
    rule: string;
    severity: Finding['severity'];
    message: string;
    /** Matched against the source with comments removed and strings kept. */
    pattern: RegExp;
}

const RULES: Rule[] = [
    { kind: 'security', rule: 'eval', severity: 'high', message: 'eval() executes arbitrary code', pattern: /\beval\s*\(/g },
    { kind: 'security', rule: 'function-constructor', severity: 'high', message: 'new Function() executes arbitrary code', pattern: /\bnew\s+Function\s*\(/g },
    { kind: 'security', rule: 'inner-html', severity: 'medium', message: 'Assigning to innerHTML or outerHTML can inject markup', pattern: /\.(?:innerHTML|outerHTML)\s*\+?=(?!=)/g },
    { kind: 'security', rule: 'document-write', severity: 'medium', message: 'document.write can inject markup', pattern: /\bdocument\.write(?:ln)?\s*\(/g },
    { kind: 'security', rule: 'hardcoded-secret', severity: 'high', message: 'A credential appears to be written into the source',
        pattern: /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|private[_-]?key)\b\s*[:=]\s*["'`][^"'`\s]{6,}["'`]/gi },
    { kind: 'security', rule: 'weak-hash', severity: 'medium', message: 'MD5 and SHA-1 are not collision resistant', pattern: /createHash\s*\(\s*["'`](?:md5|sha1)["'`]/gi },
    { kind: 'security', rule: 'shell-interpolation', severity: 'high', message: 'A shell command is built from a variable',
        pattern: /\b(?:exec|execSync)\s*\(\s*(?:`[^`]*\$\{|[^)"'`]*\+)/g },
    { kind: 'security', rule: 'sql-concatenation', severity: 'high', message: 'An SQL statement is built by concatenation',
        pattern: /["'`]\s*(?:SELECT|INSERT|UPDATE|DELETE)\b[^"'`]*["'`]\s*\+|`\s*(?:SELECT|INSERT|UPDATE|DELETE)\b[^`]*\$\{/gi },
    { kind: 'security', rule: 'insecure-transport', severity: 'low', message: 'A plain http:// address is used', pattern: /["'`]http:\/\/(?!localhost|127\.0\.0\.1)[^"'`\s]+/g },
    { kind: 'performance', rule: 'await-in-loop', severity: 'medium', message: 'await inside a loop runs the iterations one after another',
        pattern: /\b(?:for|while)\b[^{]*\{(?:[^{}]|\{[^{}]*\})*\bawait\b/g },
    { kind: 'performance', rule: 'nested-loop', severity: 'medium', message: 'A loop inside a loop is quadratic in its input',
        pattern: /\b(?:for|while)\b[^{]*\{(?:[^{}]|\{[^{}]*\})*\b(?:for|while)\s*\(/g },
    { kind: 'performance', rule: 'sync-io', severity: 'medium', message: 'Synchronous file or process calls block the event loop',
        pattern: /\b(?:readFileSync|writeFileSync|readdirSync|statSync|existsSync|execSync|spawnSync)\s*\(/g },
    { kind: 'performance', rule: 'json-clone', severity: 'low', message: 'JSON.parse(JSON.stringify(x)) is a slow way to copy', pattern: /JSON\.parse\s*\(\s*JSON\.stringify\s*\(/g },
    { kind: 'performance', rule: 'linear-search-in-loop', severity: 'low', message: 'A linear search inside a loop; a Set or Map lookup is constant time',
        pattern: /\b(?:for|while)\b[^{]*\{(?:[^{}]|\{[^{}]*\})*\.(?:indexOf|includes|find)\s*\(/g }
];

function withoutComments(source: string): string {
    const { code } = stripLiterals(source);
    // Keep the original text wherever the stripped text still has it (that is, outside comments and inside string quotes).
    let out = '';
    let inString: string | undefined;
    for (let i = 0; i < source.length; i++) {
        const stripped = code[i] ?? ' ';
        if (inString) {
            out += source[i];
            if (stripped === inString) { inString = undefined; }
        } else if (stripped === '"' || stripped === '\'' || stripped === '`') {
            inString = stripped;
            out += source[i];
        } else {
            out += stripped;
        }
    }
    return out;
}

/** Measure a source file. */
export function analyzeSource(source: string): CodeMetrics {
    const { code, commentLines } = stripLiterals(source);
    const rawLines = source.split('\n');
    const codeLineTexts = code.split('\n');
    const codeLines = codeLineTexts.filter(l => l.trim().length > 0).length;
    const functions = findFunctions(code);
    const cyclomaticComplexity = decisionPoints(code) + 1;

    const seen = new Map<string, number>();
    let meaningful = 0, duplicates = 0;
    for (const text of codeLineTexts) {
        const key = text.trim();
        if (key.length > 15) {
            meaningful++;
            if (seen.has(key)) { duplicates++; }
            seen.set(key, 1);
        }
    }

    const sources: string[] = [];
    const importPattern = /\bimport\b[^;'"`]*?from\s*(["'`])|\brequire\s*\(\s*(["'`])|\bimport\s*(["'`])/g;
    let m: RegExpExecArray | null;
    while ((m = importPattern.exec(code)) !== null) {
        const quote = m.index + m[0].length - 1;
        const close = source.indexOf(source[quote], quote + 1);
        if (close > quote) { sources.push(source.slice(quote + 1, close)); }
    }
    const relative = sources.filter(s => s.startsWith('.'));

    const scanned = withoutComments(source);
    const findings: Finding[] = [];
    for (const rule of RULES) {
        rule.pattern.lastIndex = 0;
        let hit: RegExpExecArray | null;
        while ((hit = rule.pattern.exec(scanned)) !== null) {
            findings.push({ kind: rule.kind, rule: rule.rule, severity: rule.severity, message: rule.message, line: lineOf(scanned, hit.index) });
            if (hit[0].length === 0) { rule.pattern.lastIndex++; }
        }
    }
    findings.sort((a, b) => a.line - b.line);

    const volume = halsteadVolume(code);
    const maintainability = codeLines === 0 ? 100 : Math.max(0, Math.min(100,
        (171 - 5.2 * Math.log(Math.max(volume, 1)) - 0.23 * cyclomaticComplexity - 16.2 * Math.log(codeLines)) * 100 / 171));

    return {
        lines: rawLines.length,
        codeLines,
        commentLines: commentLines.size,
        commentRatio: codeLines + commentLines.size ? commentLines.size / (codeLines + commentLines.size) : 0,
        functions,
        classes: (code.match(/\bclass\s+[A-Za-z_$]/g) || []).length,
        cyclomaticComplexity,
        averageFunctionComplexity: functions.length ? functions.reduce((s, f) => s + f.complexity, 0) / functions.length : cyclomaticComplexity,
        maxNesting: Math.max(0, maxDepth(code) - (functions.length ? 1 : 0)),
        longLines: rawLines.filter(l => l.length > 120).length,
        duplicateLineRatio: meaningful ? duplicates / meaningful : 0,
        halsteadVolume: volume,
        maintainabilityIndex: maintainability,
        naming: namingMetrics(code),
        imports: {
            total: sources.length,
            relative: relative.length,
            external: sources.length - relative.length,
            deepRelative: relative.filter(s => (s.match(/\.\.\//g) || []).length >= 2).length,
            sources
        },
        findings
    };
}

/** How much a set of findings takes off a score of 1. */
export function findingPenalty(findings: Finding[]): number {
    const weight = { high: 0.3, medium: 0.15, low: 0.05 };
    return Math.min(1, findings.reduce((sum, f) => sum + weight[f.severity], 0));
}

/**
 * Imports that cross this extension's layers the wrong way: `common` may import
 * from neither `browser` nor `node`, and those two may not import from each other.
 */
export function layerViolations(fileUri: string, metrics: CodeMetrics): string[] {
    const layer = /[\\/](common|browser|node)[\\/]/.exec(fileUri)?.[1];
    if (!layer) {
        return [];
    }
    const forbidden = layer === 'common' ? ['browser', 'node'] : [layer === 'browser' ? 'node' : 'browser'];
    return metrics.imports.sources.filter(source =>
        source.startsWith('.') && forbidden.some(other => new RegExp(`(?:^|/)${other}(?:/|$)`).test(source))
        || (layer !== 'browser' && /\/lib\/browser(?:\/|$)/.test(source) && !/\/lib\/browser\/preferences\//.test(source))
        || (layer !== 'node' && /\/lib\/node(?:\/|$)/.test(source)));
}
