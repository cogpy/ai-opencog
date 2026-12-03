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

import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { execFile } from 'child_process';
import { analyzeSource, CodeMetrics } from '../../common/code-metrics';

export interface FileAnalysis {
    /** Path relative to the workspace root, with forward slashes. */
    file: string;
    hash: string;
    isTest: boolean;
    metrics: CodeMetrics;
}

export interface WorkspaceAnalysis {
    root: string;
    analyzedAt: number;
    files: FileAnalysis[];
    /** Files that were skipped because they could not be read or were too large. */
    skipped: number;
}

const SOURCE = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
const TEST = /(?:\.(?:spec|test)\.[a-z]+$)|(?:^|\/)(?:tests?|__tests__)\//;
const IGNORED_DIRECTORIES = new Set(['node_modules', '.git', 'lib', 'dist', 'build', 'out', 'coverage', '.next', 'vendor']);
const MAX_FILE_BYTES = 1_000_000;
const MAX_FILES = 5000;

/** A file URI or a path, as a path. */
export function toFsPath(uriOrPath: string): string {
    if (uriOrPath.startsWith('file://')) {
        const decoded = decodeURIComponent(uriOrPath.slice('file://'.length));
        return /^\/[A-Za-z]:/.test(decoded) ? decoded.slice(1) : decoded;
    }
    return uriOrPath;
}

/**
 * Reads the JavaScript and TypeScript sources of a workspace and measures each
 * one. Everything the code analytics service reports comes from here: from the
 * files that are actually on disk.
 */
export class WorkspaceAnalyzer {

    private readonly cache = new Map<string, { hash: string; metrics: CodeMetrics }>();

    async analyze(rootOrFile: string): Promise<WorkspaceAnalysis> {
        const root = path.resolve(toFsPath(rootOrFile));
        const stat = await fs.promises.stat(root).catch(() => undefined);
        if (!stat) {
            throw new Error(`Nothing to analyse: '${root}' does not exist`);
        }
        const base = stat.isDirectory() ? root : path.dirname(root);
        const paths = stat.isDirectory() ? await this.listSources(root) : [root];
        const files: FileAnalysis[] = [];
        let skipped = 0;
        for (const file of paths) {
            try {
                const info = await fs.promises.stat(file);
                if (info.size > MAX_FILE_BYTES) {
                    skipped++;
                    continue;
                }
                const text = await fs.promises.readFile(file, 'utf8');
                const hash = crypto.createHash('sha256').update(text).digest('hex');
                let cached = this.cache.get(file);
                if (!cached || cached.hash !== hash) {
                    cached = { hash, metrics: analyzeSource(text) };
                    this.cache.set(file, cached);
                }
                const relative = path.relative(base, file).split(path.sep).join('/');
                files.push({ file: relative, hash, isTest: TEST.test(relative), metrics: cached.metrics });
            } catch {
                skipped++;
            }
        }
        return { root: base, analyzedAt: Date.now(), files, skipped };
    }

    private async listSources(root: string): Promise<string[]> {
        const found: string[] = [];
        const pending = [root];
        while (pending.length && found.length < MAX_FILES) {
            const directory = pending.pop()!;
            let entries: fs.Dirent[];
            try {
                entries = await fs.promises.readdir(directory, { withFileTypes: true });
            } catch {
                continue;
            }
            for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
                const full = path.join(directory, entry.name);
                if (entry.isDirectory()) {
                    if (!IGNORED_DIRECTORIES.has(entry.name) && !entry.name.startsWith('.')) {
                        pending.push(full);
                    }
                } else if (entry.isFile() && SOURCE.test(entry.name) && !entry.name.endsWith('.d.ts') && !/\.min\.js$/.test(entry.name)) {
                    found.push(full);
                }
            }
        }
        return found.sort();
    }
}

export interface GitActivity {
    commits: number;
    linesAdded: number;
    linesRemoved: number;
    /** Commits whose message marks a feature or a fix, by the conventional-commit prefix or the plain word. */
    features: number;
    fixes: number;
    /** Mean hours between one commit and the next, over the period. */
    averageHoursBetweenCommits: number;
    filesChanged: Map<string, number>;
}

/** A period such as "week", "30d" or "2024-01" as a `git log --since` value. */
export function periodToSince(period: string): string | undefined {
    const named: Record<string, string> = { day: '1 day ago', week: '1 week ago', month: '1 month ago', quarter: '3 months ago', year: '1 year ago' };
    const key = period.trim().toLowerCase().replace(/^(?:last|past|this)[\s-]*/, '');
    if (named[key]) {
        return named[key];
    }
    const span = /^(\d+)\s*(d|day|days|w|week|weeks|m|month|months|y|year|years)$/.exec(key);
    if (span) {
        const unit = span[2][0] === 'd' ? 'day' : span[2][0] === 'w' ? 'week' : span[2][0] === 'm' ? 'month' : 'year';
        return `${span[1]} ${unit}s ago`;
    }
    return /^\d{4}-\d{2}(?:-\d{2})?$/.test(key) ? key : undefined;
}

/**
 * What the repository's history says happened. Resolves to undefined when the
 * directory is not a git repository or git is not installed: the caller then
 * reports that it has no history, not a guess.
 */
export function gitActivity(root: string, options: { since?: string; author?: string } = {}): Promise<GitActivity | undefined> {
    const args = ['log', '--no-merges', '--numstat', '--date=unix', '--pretty=format:%x01%H%x02%ad%x02%s'];
    if (options.since) {
        args.push(`--since=${options.since}`);
    }
    if (options.author) {
        args.push(`--author=${options.author}`);
    }
    return new Promise(resolve => {
        execFile('git', args, { cwd: toFsPath(root), maxBuffer: 64 * 1024 * 1024, timeout: 30_000 }, (error, stdout) => {
            if (error) {
                resolve(undefined);
                return;
            }
            const activity: GitActivity = { commits: 0, linesAdded: 0, linesRemoved: 0, features: 0, fixes: 0, averageHoursBetweenCommits: 0, filesChanged: new Map() };
            const times: number[] = [];
            for (const block of stdout.split('\x01').slice(1)) {
                const [header, ...lines] = block.split('\n');
                const [, date, subject = ''] = header.split('\x02');
                activity.commits++;
                times.push(Number(date));
                if (/^feat(?:\(.+\))?!?:|\b(?:add|implement|introduce)\b/i.test(subject)) { activity.features++; }
                if (/^fix(?:\(.+\))?!?:|\b(?:fix|fixes|fixed|bug)\b/i.test(subject)) { activity.fixes++; }
                for (const line of lines) {
                    const stat = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
                    if (stat) {
                        activity.linesAdded += stat[1] === '-' ? 0 : Number(stat[1]);
                        activity.linesRemoved += stat[2] === '-' ? 0 : Number(stat[2]);
                        activity.filesChanged.set(stat[3], (activity.filesChanged.get(stat[3]) || 0) + 1);
                    }
                }
            }
            if (times.length > 1) {
                times.sort((a, b) => a - b);
                activity.averageHoursBetweenCommits = (times[times.length - 1] - times[0]) / (times.length - 1) / 3600;
            }
            resolve(activity);
        });
    });
}
