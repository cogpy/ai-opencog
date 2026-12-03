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
import { DistributedReasoningServiceImpl } from '../node/distributed-reasoning-service-impl';
import { ReasoningNodeWorkerImpl } from '../node/reasoning-node-worker';
import { PLNReasoningEngine, PatternMatchingEngine, CodeAnalysisReasoningEngine } from '../node/reasoning-engines';
import { ReasoningQuery } from '../common/opencog-types';

const logger: any = { info: () => { }, warn: () => { }, error: () => { }, debug: () => { }, trace: () => { }, log: () => { } };

const QUERY: ReasoningQuery = {
    type: 'deductive',
    atoms: [
        { type: 'ImplicationLink', outgoing: [{ type: 'ConceptNode', name: 'rain' }, { type: 'ConceptNode', name: 'wet' }], truthValue: { strength: 0.9, confidence: 0.9 } } as any,
        { type: 'ConceptNode', name: 'rain', truthValue: { strength: 1, confidence: 0.9 } } as any
    ]
};

describe('Distributed reasoning executes on real workers', () => {
    let service: DistributedReasoningServiceImpl;
    beforeEach(() => { service = new DistributedReasoningServiceImpl(logger); });

    it('runs a task on the worker attached to the node, and returns that worker\'s answer', async () => {
        const calls: ReasoningQuery[] = [];
        const answer = { conclusion: [{ type: 'ConceptNode', name: 'from-the-worker' }], confidence: 0.77, explanation: 'computed by the attached worker' };
        const worker: any = {
            executeTask: async (query: ReasoningQuery) => { calls.push(query); return answer; },
            getCapabilities: () => ['deductive'],
            getStatus: async () => ({ status: 'online', workload: 0, performance: {} }),
            shutdown: async () => { }
        };
        const nodeId = await service.registerNode({ endpoint: 'tcp://elsewhere:9000', capabilities: ['deductive'] } as any);
        service.attachWorker(nodeId, worker);

        const result = await service.submitTask(QUERY);
        expect(calls).to.have.length(1);
        expect(calls[0]).to.equal(QUERY);
        expect(result.nodesUsed).to.equal(1);
        expect(result.nodeResults[0].nodeId).to.equal(nodeId);
        expect(result.nodeResults[0].error).to.equal(undefined);
        expect(result.nodeResults[0].result).to.equal(answer);
        expect(result.aggregatedResult.confidence).to.be.closeTo(0.77, 1e-9);
        expect(result.aggregatedResult.conclusion![0].name).to.equal('from-the-worker');

        const node = (await service.getActiveNodes()).find(n => n.id === nodeId)!;
        expect(node.performance.tasksCompleted).to.equal(1);
        expect(node.performance.tasksErrored).to.equal(0);
    });

    it('fails clearly on a remote endpoint with no worker: nothing is made up', async () => {
        const nodeId = await service.registerNode({ endpoint: 'tcp://elsewhere:9000', capabilities: ['deductive'] } as any);
        const failures: Array<{ taskId: string; error: string }> = [];
        service.onTaskFailed(e => failures.push(e));

        let error: Error | undefined;
        try { await service.submitTask(QUERY); } catch (e) { error = e as Error; }
        expect(error, 'the task must be rejected').to.be.instanceOf(Error);
        expect(error!.message).to.match(/failed/);
        expect(failures).to.have.length(1);
        expect(failures[0].error).to.equal('All nodes failed to execute the task');

        const node = (await service.getActiveNodes()).find(n => n.id === nodeId) ?? (service as any).nodeRegistry.get(nodeId);
        expect(node.performance.tasksErrored).to.equal(1);
        expect(node.performance.tasksCompleted).to.equal(0);
    });

    it('says why a node cannot run a task', async () => {
        const nodeId = await service.registerNode({ endpoint: 'tcp://elsewhere:9000', capabilities: ['deductive'] } as any);
        const node = (service as any).nodeRegistry.get(nodeId);
        let error: Error | undefined;
        try { await (service as any).executeOnNode(node, QUERY); } catch (e) { error = e as Error; }
        expect(error!.message).to.contain(`Node ${nodeId} at 'tcp://elsewhere:9000' has no worker attached`);
        expect(error!.message).to.contain('no transport to remote nodes is implemented');
    });

    it('refuses to attach a worker to a node that is not registered', () => {
        expect(() => service.attachWorker('nobody', {} as any)).to.throw('Node nobody is not registered');
    });

    it('registers this process as a node when there is none, and reasons with the real engines', async () => {
        expect(await service.getActiveNodes()).to.have.length(0);
        const result = await service.submitTask(QUERY);
        const nodes = await service.getActiveNodes();
        expect(nodes).to.have.length(1);
        expect(nodes[0].capabilities).to.include('deductive');
        expect(result.nodesUsed).to.equal(1);
        expect(result.nodeResults[0].error).to.equal(undefined);

        // The same query run directly on a worker built from the same engines gives the same answer.
        const direct = await new ReasoningNodeWorkerImpl(logger, new PLNReasoningEngine(), new PatternMatchingEngine(), new CodeAnalysisReasoningEngine()).executeTask(QUERY);
        expect(result.nodeResults[0].result.confidence).to.equal(direct.confidence);
        expect((result.nodeResults[0].result.conclusion || []).map((a: any) => a.name))
            .to.deep.equal((direct.conclusion || []).map((a: any) => a.name));
    });

    it('registers a local node with a given worker and uses it', async () => {
        let ran = 0;
        const worker: any = {
            executeTask: async () => { ran++; return { conclusion: [], confidence: 0.5, explanation: 'local' }; },
            getCapabilities: () => ['deductive', 'inductive'],
            getStatus: async () => ({ status: 'online', workload: 0, performance: {} }),
            shutdown: async () => { }
        };
        const nodeId = await service.registerLocalNode(worker);
        const [node] = await service.getActiveNodes();
        expect(node.id).to.equal(nodeId);
        expect(node.capabilities).to.deep.equal(['deductive', 'inductive']);
        await service.submitTask(QUERY);
        await service.submitTask({ ...QUERY, type: 'inductive' });
        expect(ran).to.equal(2);
    });
});
