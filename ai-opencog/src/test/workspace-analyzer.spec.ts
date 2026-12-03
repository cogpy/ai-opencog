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
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { WorkspaceAnalyzer, gitActivity, periodToSince, toFsPath } from '../node/analytics/workspace-analyzer';
import { COMPLEX, DANGER, makeTempDir, makeWorkspace, remove, write } from './workspace-fixture';

describe('WorkspaceAnalyzer', () => {
    let root: string;
    beforeEach(() => { root = makeWorkspace(); });
    afterEach(() => remove(root));

    it('measures the sources that are on disk, and only those', async () => {
        write(root, 'node_modules/pkg/index.js', 'eval("x");');
        write(root, 'lib/built.js', 'eval("x");');
        write(root, '.hidden/secret.ts', 'eval("x");');
        write(root, 'src/types.d.ts', 'declare const x: number;');
        write(root, 'src/vendor.min.js', 'eval("x");');
        write(root, 'README.md', '# not source');

        const analysis = await new WorkspaceAnalyzer().analyze(root);
        expect(analysis.root).to.equal(root);
        expect(analysis.files.map(f => f.file)).to.deep.equal(['src/complex.spec.ts', 'src/complex.ts', 'src/danger.ts', 'src/util.ts']);
        expect(analysis.files.map(f => f.isTest)).to.deep.equal([true, false, false, false]);
        expect(analysis.skipped).to.equal(0);

        const complex = analysis.files[1];
        expect(complex.hash).to.equal(crypto.createHash('sha256').update(COMPLEX).digest('hex'));
        expect(complex.metrics.lines).to.equal(74);
        expect(complex.metrics.functions).to.have.length(1);
        expect(complex.metrics.functions[0]).to.include({ name: 'crunch', line: 1, length: 74, parameters: 3, complexity: 66 });
        expect(analysis.files[2].metrics.findings.map(f => `${f.rule}@${f.line}`)).to.deep.equal(['eval@2', 'hardcoded-secret@4']);
    });

    it('accepts a file URI and a single file', async () => {
        const viaUri = await new WorkspaceAnalyzer().analyze('file://' + root);
        expect(viaUri.files).to.have.length(4);
        const single = await new WorkspaceAnalyzer().analyze(path.join(root, 'src', 'danger.ts'));
        expect(single.root).to.equal(path.join(root, 'src'));
        expect(single.files.map(f => f.file)).to.deep.equal(['danger.ts']);
    });

    it('sees an edit, and skips what is too large to read', async () => {
        const analyzer = new WorkspaceAnalyzer();
        const before = await analyzer.analyze(root);
        write(root, 'src/danger.ts', DANGER.replace('eval(input)', 'input'));
        write(root, 'src/huge.js', '// ' + 'x'.repeat(1_000_001));
        const after = await analyzer.analyze(root);
        expect(after.skipped).to.equal(1);
        expect(after.files.map(f => f.file)).to.not.include('src/huge.js');
        const danger = (a: typeof after) => a.files.find(f => f.file === 'src/danger.ts')!;
        expect(danger(after).hash).to.not.equal(danger(before).hash);
        expect(danger(after).metrics.findings.map(f => f.rule)).to.deep.equal(['hardcoded-secret']);
        // An unchanged file keeps its hash and its measurements.
        expect(after.files.find(f => f.file === 'src/complex.ts')!.metrics).to.equal(before.files.find(f => f.file === 'src/complex.ts')!.metrics);
    });

    it('finds nothing in an empty directory and refuses a path that does not exist', async () => {
        const empty = makeTempDir('opencog-empty-');
        try {
            const analysis = await new WorkspaceAnalyzer().analyze(empty);
            expect(analysis.files).to.deep.equal([]);
            expect(analysis.skipped).to.equal(0);
        } finally {
            remove(empty);
        }
        let error: Error | undefined;
        try { await new WorkspaceAnalyzer().analyze(path.join(root, 'no-such-dir')); } catch (e) { error = e as Error; }
        expect(error!.message).to.match(/Nothing to analyse: .*no-such-dir' does not exist/);
    });
});

describe('Paths and periods', () => {
    it('turns a file URI into a path', () => {
        expect(toFsPath('file:///home/me/my%20project')).to.equal('/home/me/my project');
        expect(toFsPath('file:///C:/work/x')).to.equal('C:/work/x');
        expect(toFsPath('/plain/path')).to.equal('/plain/path');
    });

    it('turns a period into a git --since value', () => {
        expect(periodToSince('week')).to.equal('1 week ago');
        expect(periodToSince('Last Month')).to.equal('1 month ago');
        expect(periodToSince('quarter')).to.equal('3 months ago');
        expect(periodToSince('30d')).to.equal('30 days ago');
        expect(periodToSince('2 weeks')).to.equal('2 weeks ago');
        expect(periodToSince('2024-01')).to.equal('2024-01');
        expect(periodToSince('whenever')).to.equal(undefined);
    });
});

describe('Git activity', () => {
    let repo: string;
    const git = (args: string[], date?: Date) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
        cwd: repo,
        stdio: 'pipe',
        env: { ...process.env, ...(date ? { GIT_AUTHOR_DATE: date.toISOString(), GIT_COMMITTER_DATE: date.toISOString() } : {}) }
    });

    before(() => {
        repo = makeTempDir('opencog-git-');
        git(['init', '-q']);
        git(['config', 'user.name', 'Test Author']);
        git(['config', 'user.email', 'author@example.invalid']);
        const now = Date.now();
        write(repo, 'a.ts', 'export const a = 1;\nexport const b = 2;\nexport const c = 3;');
        write(repo, 'complex.ts', COMPLEX);
        git(['add', '.']);
        git(['commit', '-q', '-m', 'feat: add a'], new Date(now - 3 * 3600_000));
        write(repo, 'a.ts', 'export const a = 1;\nexport const b = 2;\nexport const c = 4;');
        write(repo, 'b.ts', 'export const d = 1;\nexport const e = 2;');
        write(repo, 'complex.ts', COMPLEX.replace('let total = 0;', 'let total = 1;'));
        git(['add', '.']);
        git(['commit', '-q', '-m', 'fix: wrong constant'], new Date(now - 1 * 3600_000));
    });
    after(() => remove(repo));

    it('is undefined outside a repository', async () => {
        const plain = makeTempDir('opencog-plain-');
        try {
            expect(await gitActivity(plain)).to.equal(undefined);
        } finally {
            remove(plain);
        }
    });

    it('counts the commits, lines and files the history records', async () => {
        const activity = (await gitActivity(repo))!;
        expect(activity.commits).to.equal(2);
        expect(activity.features).to.equal(1);
        expect(activity.fixes).to.equal(1);
        // commit 1: 3 + 74 lines; commit 2: one line changed in each of two files, and a new 2-line file
        expect(activity.linesAdded).to.equal(77 + 4);
        expect(activity.linesRemoved).to.equal(2);
        expect(Object.fromEntries(activity.filesChanged)).to.deep.equal({ 'a.ts': 2, 'complex.ts': 2, 'b.ts': 1 });
        expect(activity.averageHoursBetweenCommits).to.be.closeTo(2, 1e-9);
    });

    it('filters by author and by period', async () => {
        expect((await gitActivity(repo, { author: 'Test Author' }))!.commits).to.equal(2);
        expect((await gitActivity(repo, { author: 'Somebody Else' }))!.commits).to.equal(0);
        expect((await gitActivity(repo, { since: '2 hours ago' }))!.commits).to.equal(1);
        expect((await gitActivity(repo, { since: periodToSince('week') }))!.commits).to.equal(2);
        expect(fs.existsSync(path.join(repo, '.git'))).to.equal(true);
    });
});
