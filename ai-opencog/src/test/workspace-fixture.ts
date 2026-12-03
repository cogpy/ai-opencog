// *****************************************************************************
// Copyright (C) 2024 Eclipse Foundation and others.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * A 74-line function: 62 ifs and three loops (cyclomatic complexity 66), a loop
 * inside a loop starting on line 65 and an await inside a loop starting on line 70.
 */
export const COMPLEX = [
    'export async function crunch(items: number[], other: number[], flag: number) {',
    '    let total = 0;',
    ...Array.from({ length: 62 }, (_, i) => `    if (flag === ${i}) { total += ${i}; }`),
    '    for (const a of items) {',
    '        for (const b of other) {',
    '            total += a * b;',
    '        }',
    '    }',
    '    for (const item of items) {',
    '        await save(item);',
    '    }',
    '    return total;',
    '}'
].join('\n');

export const DANGER = [
    'export function run(input: string) {',
    '    return eval(input);',
    '}',
    'export const apiKey = "sk_live_1234567890";'
].join('\n');

export const UTIL = 'export const short = (s: string) => s.substr(1);';

export const SPEC = "import { crunch } from './complex';\nit('works', () => { eval('1'); crunch([], [], 0); });";

export function write(root: string, file: string, content: string): void {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
}

export function makeTempDir(prefix: string): string {
    return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/** A workspace with one complex file, one dangerous file, one small file and a test. */
export function makeWorkspace(): string {
    const root = makeTempDir('opencog-ws-');
    write(root, 'src/complex.ts', COMPLEX);
    write(root, 'src/danger.ts', DANGER);
    write(root, 'src/util.ts', UTIL);
    write(root, 'src/complex.spec.ts', SPEC);
    return root;
}

export function remove(root: string): void {
    fs.rmSync(root, { recursive: true, force: true });
}
