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

import { PreferenceSchema } from '@theia/core/lib/common/preferences/preference-schema';

export const EDITOR_INTEGRATION_PREFERENCE = 'ai-opencog.editorIntegration.enabled';
export const TOOLS_PREFERENCE = 'ai-opencog.tools.enabled';
export const BEHAVIOR_MONITORING_PREFERENCE = 'ai-opencog.behaviorMonitoring.enabled';
export const SENSOR_MOTOR_PREFERENCE = 'ai-opencog.sensorMotor.enabled';

/**
 * Which parts of the extension run. The two that watch the user or act on the
 * workspace by themselves are off until someone turns them on.
 */
export const AiOpenCogPreferenceSchema: PreferenceSchema = {
    properties: {
        [EDITOR_INTEGRATION_PREFERENCE]: {
            type: 'boolean',
            default: true,
            description: 'Semantic completion, refactoring code actions, hovers and real-time analysis in JavaScript and TypeScript editors. Turning it back on takes effect after a reload.'
        },
        [TOOLS_PREFERENCE]: {
            type: 'boolean',
            default: true,
            description: 'Register the OpenCog tools (AtomSpace query, reasoning, pattern recognition, knowledge extraction) for language models to call.'
        },
        [BEHAVIOR_MONITORING_PREFERENCE]: {
            type: 'boolean',
            default: false,
            description: 'Record editor, command, file and workspace activity and feed it to the learning agents. Takes effect after a reload when turned off.'
        },
        [SENSOR_MOTOR_PREFERENCE]: {
            type: 'boolean',
            default: false,
            description: 'Run the sensor-motor loop: sensors on code changes, activity and the environment, and actuators that may change settings, run tasks or edit code without being asked.'
        }
    }
};
