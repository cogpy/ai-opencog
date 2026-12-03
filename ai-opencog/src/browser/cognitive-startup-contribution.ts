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

import type { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import {
    BEHAVIOR_MONITORING_PREFERENCE,
    EDITOR_INTEGRATION_PREFERENCE,
    SENSOR_MOTOR_PREFERENCE,
    TOOLS_PREFERENCE
} from './ai-opencog-preferences';

/** The slice of PreferenceService this contribution needs. */
export interface StartupPreferences {
    readonly ready: Promise<void>;
    get<T>(preferenceName: string, defaultValue?: T): T | undefined;
    onPreferenceChanged(listener: (change: { preferenceName: string }) => void): Disposable;
}

/** The services this contribution starts, each resolved only when it is wanted. */
export interface CognitiveStartupServices {
    editorIntegration(): Disposable;
    behaviorMonitor(): Disposable;
    sensorMotor(): { start(): Promise<void>; stop(): Promise<void>; isActive(): boolean };
    tools(): { registerTools(): void; unregisterTools(): void };
}

/**
 * Starts the parts of the extension that nothing else asks for.
 *
 * The editor integration, the behaviour monitor and the sensor-motor service were
 * bound in the container but injected nowhere, so they were never constructed and
 * never ran; the OpenCog tools were written but never registered. This contribution
 * brings each one up when the application starts, according to its preference, and
 * takes it down again when the application stops.
 *
 * A service that fails to start is logged and skipped: one of them failing must not
 * stop the others, or the application.
 */
export class CognitiveStartupContribution implements FrontendApplicationContribution {

    protected readonly toDispose = new DisposableCollection();
    protected readonly running = new Map<string, Disposable>();

    constructor(
        protected readonly services: CognitiveStartupServices,
        protected readonly preferences: StartupPreferences
    ) {}

    async onStart(): Promise<void> {
        await this.preferences.ready;
        for (const feature of this.features()) {
            await this.apply(feature);
        }
        this.toDispose.push(this.preferences.onPreferenceChanged(change => {
            const feature = this.features().find(f => f.preference === change.preferenceName);
            if (feature) {
                this.apply(feature);
            }
        }));
    }

    onStop(): void {
        this.toDispose.dispose();
        for (const name of Array.from(this.running.keys())) {
            this.stop(name);
        }
    }

    /** The names of the features running now. */
    get active(): string[] {
        return Array.from(this.running.keys()).sort();
    }

    protected features(): Array<{ preference: string; fallback: boolean; start: () => Promise<Disposable> | Disposable }> {
        return [
            {
                preference: EDITOR_INTEGRATION_PREFERENCE, fallback: true,
                start: () => this.services.editorIntegration()
            },
            {
                preference: TOOLS_PREFERENCE, fallback: true,
                start: () => {
                    const tools = this.services.tools();
                    tools.registerTools();
                    return Disposable.create(() => tools.unregisterTools());
                }
            },
            {
                preference: BEHAVIOR_MONITORING_PREFERENCE, fallback: false,
                start: () => this.services.behaviorMonitor()
            },
            {
                preference: SENSOR_MOTOR_PREFERENCE, fallback: false,
                start: async () => {
                    const sensorMotor = this.services.sensorMotor();
                    await sensorMotor.start();
                    return Disposable.create(() => { sensorMotor.stop().catch(error => console.error(error)); });
                }
            }
        ];
    }

    protected async apply(feature: { preference: string; fallback: boolean; start: () => Promise<Disposable> | Disposable }): Promise<void> {
        const wanted = this.preferences.get<boolean>(feature.preference, feature.fallback) === true;
        const running = this.running.has(feature.preference);
        if (wanted && !running) {
            try {
                this.running.set(feature.preference, await feature.start());
            } catch (error) {
                console.error(`ai-opencog: ${feature.preference} did not start:`, error);
            }
        } else if (!wanted && running) {
            this.stop(feature.preference);
        }
    }

    protected stop(name: string): void {
        const disposable = this.running.get(name);
        this.running.delete(name);
        try {
            disposable?.dispose();
        } catch (error) {
            console.error(`ai-opencog: ${name} did not stop cleanly:`, error);
        }
    }
}
