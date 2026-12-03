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

import { injectable, inject } from '@theia/core/shared/inversify';
import { WebSocketConnectionProvider } from '@theia/core/lib/browser/messaging';
import { DistributedReasoningService, DISTRIBUTED_REASONING_SERVICE_PATH } from '../common/distributed-reasoning-service';

type Call<K extends keyof DistributedReasoningService> = DistributedReasoningService[K];

/**
 * Frontend proxy for the distributed reasoning service the backend exposes at
 * DISTRIBUTED_REASONING_SERVICE_PATH.
 */
@injectable()
export class FrontendDistributedReasoningService implements DistributedReasoningService {

    protected readonly proxy: DistributedReasoningService;

    constructor(@inject(WebSocketConnectionProvider) connectionProvider: WebSocketConnectionProvider) {
        this.proxy = connectionProvider.createProxy<DistributedReasoningService>(DISTRIBUTED_REASONING_SERVICE_PATH);
    }

    submitTask(...args: Parameters<Call<'submitTask'>>): ReturnType<Call<'submitTask'>> {
        return this.proxy.submitTask(...args);
    }

    getTaskStatus(...args: Parameters<Call<'getTaskStatus'>>): ReturnType<Call<'getTaskStatus'>> {
        return this.proxy.getTaskStatus(...args);
    }

    cancelTask(...args: Parameters<Call<'cancelTask'>>): ReturnType<Call<'cancelTask'>> {
        return this.proxy.cancelTask(...args);
    }

    registerNode(...args: Parameters<Call<'registerNode'>>): ReturnType<Call<'registerNode'>> {
        return this.proxy.registerNode(...args);
    }

    deregisterNode(...args: Parameters<Call<'deregisterNode'>>): ReturnType<Call<'deregisterNode'>> {
        return this.proxy.deregisterNode(...args);
    }

    sendHeartbeat(...args: Parameters<Call<'sendHeartbeat'>>): ReturnType<Call<'sendHeartbeat'>> {
        return this.proxy.sendHeartbeat(...args);
    }

    getActiveNodes(): ReturnType<Call<'getActiveNodes'>> {
        return this.proxy.getActiveNodes();
    }

    getNodesByCapability(...args: Parameters<Call<'getNodesByCapability'>>): ReturnType<Call<'getNodesByCapability'>> {
        return this.proxy.getNodesByCapability(...args);
    }

    getSystemStats(): ReturnType<Call<'getSystemStats'>> {
        return this.proxy.getSystemStats();
    }

    updateConfig(...args: Parameters<Call<'updateConfig'>>): ReturnType<Call<'updateConfig'>> {
        return this.proxy.updateConfig(...args);
    }

    getConfig(): ReturnType<Call<'getConfig'>> {
        return this.proxy.getConfig();
    }

    healthCheck(): ReturnType<Call<'healthCheck'>> {
        return this.proxy.healthCheck();
    }
}
