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

import * as os from 'os';
import { SystemSnapshot, setSystemProbe } from '../common/telemetry';

let last: { time: number; usage: NodeJS.CpuUsage } | undefined;

/** Measure this Node process: CPU since the previous call, resident memory, machine memory, uptime. */
export function measureNodeProcess(): SystemSnapshot {
    const now = Date.now();
    const usage = process.cpuUsage();
    let cpuPercent: number | undefined;
    if (last && now > last.time) {
        const spentMicros = (usage.user - last.usage.user) + (usage.system - last.usage.system);
        // Percent of one core: 100 means one core fully busy for the whole interval.
        cpuPercent = Math.max(0, spentMicros / 1000 / (now - last.time) * 100);
    }
    last = { time: now, usage };
    return {
        cpuPercent,
        memoryUsedMb: process.memoryUsage().rss / (1024 * 1024),
        memoryTotalMb: os.totalmem() / (1024 * 1024),
        uptimeMs: process.uptime() * 1000
    };
}

/** Make the shared telemetry measure this process through the operating system. */
export function installNodeSystemProbe(): void {
    setSystemProbe(measureNodeProcess);
}
