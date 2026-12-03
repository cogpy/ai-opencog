// *****************************************************************************
// Copyright (C) 2024 Eclipse Foundation and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { analyzeSource, findingPenalty, layerViolations, stripLiterals } from '../common/code-metrics';

const SAMPLE = [
    "import { a } from './a';",                              // 1
    "import { b } from '../../deep/b';",                     // 2
    "import * as fs from 'fs';",                             // 3
    '',                                                      // 4
    '// if (x) { for (;;) {} }  a comment is not code',      // 5
    'export class Thing {',                                  // 6
    '    classify(n: number, flag: boolean): string {',      // 7
    '        if (n > 10 && flag) {',                         // 8
    "            return 'if (big) { while }';",              // 9
    '        } else if (n > 5 || flag) {',                   // 10
    "            return 'medium';",                          // 11
    '        }',                                             // 12
    '        for (let i = 0; i < n; i++) {',                 // 13
    '            if (i === 3) {',                            // 14
    "                return 'three';",                       // 15
    '            }',                                         // 16
    '        }',                                             // 17
    "        return 'small';",                               // 18
    '    }',                                                 // 19
    '}',                                                     // 20
    '',                                                      // 21
    'function plain() {',                                    // 22
    '    return 1;',                                         // 23
    '}',                                                     // 24
    '',                                                      // 25
    'const arrow = (x: number) => {',                        // 26
    '    return x ? 1 : 2;',                                 // 27
    '};'                                                     // 28
].join('\n');

describe('Code metrics', () => {

    it('blanks strings and comments while keeping offsets and lines', () => {
        const source = 'const a = "if {"; // for {\n/* while\n { */ let b = `x${1}`;';
        const { code, commentLines } = stripLiterals(source);
        expect(code.length).to.equal(source.length);
        expect(code.split('\n').length).to.equal(3);
        expect(code).to.not.match(/if|for|while/);
        expect(code).to.not.contain('{');
        expect(code).to.contain('const a = "');
        expect(code).to.contain('let b = `');
        expect(Array.from(commentLines).sort()).to.deep.equal([1, 2, 3]);
    });

    it('finds the functions and where they start', () => {
        const metrics = analyzeSource(SAMPLE);
        expect(metrics.functions.map(f => [f.name, f.line])).to.deep.equal([['classify', 7], ['plain', 22], ['arrow', 26]]);
        expect(metrics.classes).to.equal(1);
        expect(metrics.functions[0].parameters).to.equal(2);
        expect(metrics.functions[0].length).to.equal(13);
        expect(metrics.functions[1].parameters).to.equal(0);
        expect(metrics.functions[2].parameters).to.equal(1);
    });

    it('counts decision points, not the words inside strings and comments', () => {
        const metrics = analyzeSource(SAMPLE);
        const [classify, plain, arrow] = metrics.functions;
        // if, &&, if (else-if), ||, for, if = 6 decisions
        expect(classify.complexity).to.equal(7);
        expect(plain.complexity).to.equal(1);
        // one ternary
        expect(arrow.complexity).to.equal(2);
        expect(metrics.cyclomaticComplexity).to.equal(8);
        expect(metrics.averageFunctionComplexity).to.be.closeTo(10 / 3, 1e-12);
    });

    it('measures nesting', () => {
        const metrics = analyzeSource(SAMPLE);
        // for { if { } } inside the function body
        expect(metrics.functions[0].maxNesting).to.equal(2);
        expect(metrics.functions[1].maxNesting).to.equal(0);
        // class { method { for { if { } } } } is depth 4, less the function's own braces
        expect(metrics.maxNesting).to.equal(3);
    });

    it('counts lines, comments and imports', () => {
        const metrics = analyzeSource(SAMPLE);
        expect(metrics.lines).to.equal(28);
        expect(metrics.commentLines).to.equal(1);
        expect(metrics.codeLines).to.equal(24);
        expect(metrics.commentRatio).to.be.closeTo(1 / 25, 1e-12);
        expect(metrics.imports.sources).to.deep.equal(['./a', '../../deep/b', 'fs']);
        expect(metrics.imports).to.include({ total: 3, relative: 2, external: 1, deepRelative: 1 });
        expect(metrics.maintainabilityIndex).to.be.within(1, 99);
        expect(metrics.halsteadVolume).to.be.greaterThan(0);
    });

    it('is deterministic', () => {
        expect(analyzeSource(SAMPLE)).to.deep.equal(analyzeSource(SAMPLE));
    });

    it('measures an empty file as empty', () => {
        const metrics = analyzeSource('');
        expect(metrics.codeLines).to.equal(0);
        expect(metrics.functions).to.deep.equal([]);
        expect(metrics.cyclomaticComplexity).to.equal(1);
        expect(metrics.maintainabilityIndex).to.equal(100);
        expect(metrics.findings).to.deep.equal([]);
    });

    it('reports duplicated lines and naming', () => {
        const metrics = analyzeSource([
            'const first_value = computeSomething(1);',
            'const secondValue = computeSomething(2);',
            'const secondValue = computeSomething(2);',
            'const MAX_SIZE = 3;',
            'class lower {}'
        ].join('\n'));
        // four lines over 15 characters, one repeats an earlier one
        expect(metrics.duplicateLineRatio).to.equal(0.25);
        expect(metrics.naming.identifiers).to.equal(5);
        expect(metrics.naming.dominantConvention).to.equal('camelCase');
        // first_value (snake) and class lower (not Pascal) break convention
        expect(metrics.naming.consistency).to.be.closeTo(3 / 5, 1e-12);
    });

    it('finds security and performance problems on their lines', () => {
        const source = [
            'function run(input, items, other) {',                    // 1
            '    const password = "hunter2hunter2";',                 // 2
            '    eval(input);',                                       // 3
            '    for (const a of items) {',                           // 4
            '        for (const b of other) {',                       // 5
            '            use(a, b);',                                 // 6
            '        }',                                              // 7
            '    }',                                                  // 8
            '}',                                                      // 9
            'async function load(urls) {',                            // 10
            '    for (const url of urls) {',                          // 11
            '        await fetch(url);',                              // 12
            '    }',                                                  // 13
            '}',                                                      // 14
            '// eval(commented) and "password = \'notasecret1\'"',    // 15
            'const text = "call eval(x) later";'                      // 16
        ].join('\n');
        const found = analyzeSource(source).findings.map(f => `${f.rule}@${f.line}:${f.kind}:${f.severity}`);
        expect(found).to.include('hardcoded-secret@2:security:high');
        expect(found).to.include('eval@3:security:high');
        expect(found).to.include('nested-loop@4:performance:medium');
        expect(found).to.include('await-in-loop@11:performance:medium');
        // Nothing is found in the comment.
        expect(found.filter(f => f.includes('@15'))).to.deep.equal([]);
        expect(found.filter(f => f.startsWith('hardcoded-secret'))).to.have.length(1);
    });

    it('finds nothing in clean code', () => {
        expect(analyzeSource('export const add = (a: number, b: number) => {\n    return a + b;\n};').findings).to.deep.equal([]);
    });

    it('weighs findings by severity, capped at 1', () => {
        const finding = (severity: 'low' | 'medium' | 'high') => ({ kind: 'security' as const, rule: 'r', severity, line: 1, message: '' });
        expect(findingPenalty([])).to.equal(0);
        expect(findingPenalty([finding('high'), finding('medium'), finding('low')])).to.be.closeTo(0.5, 1e-12);
        expect(findingPenalty([finding('high'), finding('high'), finding('high'), finding('high')])).to.equal(1);
    });

    it('reports imports that cross layers the wrong way', () => {
        const metrics = analyzeSource([
            "import { x } from '../browser/x';",
            "import { y } from '../node/y';",
            "import { z } from './z';",
            "import { w } from '@theia/core/lib/browser/w';",
            "import { p } from '@theia/core/lib/browser/preferences/p';"
        ].join('\n'));
        expect(layerViolations('/repo/src/common/file.ts', metrics)).to.deep.equal(['../browser/x', '../node/y', '@theia/core/lib/browser/w']);
        expect(layerViolations('/repo/src/browser/file.ts', metrics)).to.deep.equal(['../node/y']);
        expect(layerViolations('/repo/src/node/file.ts', metrics)).to.deep.equal(['../browser/x', '@theia/core/lib/browser/w']);
        expect(layerViolations('/repo/other/file.ts', metrics)).to.deep.equal([]);
    });
});
