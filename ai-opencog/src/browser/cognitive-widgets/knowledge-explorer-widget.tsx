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

import { inject, injectable } from '@theia/core/shared/inversify';
import { BaseWidget, codicon, Message } from '@theia/core/lib/browser';
import { nls } from '@theia/core/lib/common/nls';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { KnowledgeManagementService } from '../../common/knowledge-management-service';
import { OpenCogService } from '../../common/opencog-service';
import { Atom } from '../../common/opencog-types';
import * as React from '@theia/core/shared/react';

export interface KnowledgeNode {
    id: string;
    name: string;
    type: 'concept' | 'relationship' | 'pattern' | 'file' | 'function' | 'class';
    strength: number;
    confidence: number;
    connections: string[];
    properties: Record<string, any>;
    description?: string;
}

export interface KnowledgeGraph {
    nodes: KnowledgeNode[];
    relationships: Array<{
        from: string;
        to: string;
        type: string;
        strength: number;
    }>;
}

export interface QueryResult {
    query: string;
    results: KnowledgeNode[];
    relevanceScore: number;
    timestamp: string;
}

@injectable()
export class KnowledgeExplorerWidget extends BaseWidget {
    static readonly ID = 'cognitive.knowledge-explorer';
    static readonly LABEL = nls.localize('theia/ai/cognitive/knowledgeExplorer', 'Knowledge Explorer');

    protected readonly toDispose = new DisposableCollection();
    protected knowledgeGraph: KnowledgeGraph | undefined;
    protected selectedNode: KnowledgeNode | undefined;
    protected searchQuery: string = '';
    protected queryResults: QueryResult[] = [];
    protected viewMode: 'graph' | 'list' | 'search' = 'graph';

    constructor(
        @inject(KnowledgeManagementService) protected readonly knowledgeService: KnowledgeManagementService,
        @inject(OpenCogService) protected readonly openCogService: OpenCogService
    ) {
        super();
        this.init();
    }

    protected init(): void {
        this.id = KnowledgeExplorerWidget.ID;
        this.title.label = KnowledgeExplorerWidget.LABEL;
        this.title.caption = KnowledgeExplorerWidget.LABEL;
        this.title.iconClass = codicon('graph-scatter');
        this.title.closable = true;

        this.loadKnowledgeGraph();
        this.update();
    }

    protected onActivateRequest(msg: Message): void {
        super.onActivateRequest(msg);
        this.node.focus();
    }

    protected static readonly MAX_NODES = 300;

    protected nodeTypeOf(atomType: string): KnowledgeNode['type'] {
        const type = atomType.toLowerCase();
        if (type.includes('link') || type.includes('relation')) { return 'relationship'; }
        if (type.includes('pattern')) { return 'pattern'; }
        if (type.includes('file')) { return 'file'; }
        if (type.includes('function') || type.includes('method') || type.includes('predicate')) { return 'function'; }
        if (type.includes('class')) { return 'class'; }
        return 'concept';
    }

    protected toNode(atom: Atom, fallbackId: string): KnowledgeNode {
        return {
            id: atom.id ?? fallbackId,
            name: atom.name ?? atom.type,
            type: this.nodeTypeOf(atom.type),
            // Unset truth values are shown as 0: nothing is known about them.
            strength: atom.truthValue?.strength ?? 0,
            confidence: atom.truthValue?.confidence ?? 0,
            connections: [],
            properties: { atomType: atom.type, ...(atom.metadata || {}) },
            description: typeof atom.metadata?.description === 'string' ? atom.metadata.description : undefined
        };
    }

    /**
     * The graph is what the AtomSpace and the knowledge graphs hold: every atom is
     * a node, a link atom connects the atoms it points at, and each stored
     * knowledge-graph relationship is an edge. An empty AtomSpace gives an empty graph.
     */
    protected async loadKnowledgeGraph(): Promise<void> {
        try {
            const nodes = new Map<string, KnowledgeNode>();
            const relationships: KnowledgeGraph['relationships'] = [];
            const keyOf = (atom: Atom) => atom.id ?? `${atom.type}:${atom.name ?? ''}`;
            const add = (atom: Atom): KnowledgeNode => {
                const key = keyOf(atom);
                let node = nodes.get(key);
                if (!node) {
                    nodes.set(key, node = this.toNode(atom, key));
                }
                return node;
            };
            const connect = (from: string, to: string, type: string, strength: number) => {
                const a = nodes.get(from), b = nodes.get(to);
                if (!a || !b || from === to) {
                    return;
                }
                if (!a.connections.includes(to)) { a.connections.push(to); }
                if (!b.connections.includes(from)) { b.connections.push(from); }
                relationships.push({ from, to, type, strength });
            };

            const atoms = await this.openCogService.queryAtoms({});
            this.totalAtoms = atoms.length;
            for (const atom of atoms.slice(0, KnowledgeExplorerWidget.MAX_NODES)) {
                const node = add(atom);
                for (const target of atom.outgoing || []) {
                    connect(node.id, add(target).id, atom.type, atom.truthValue?.strength ?? 0);
                }
            }
            try {
                for (const graph of await this.knowledgeService.getKnowledgeGraphs()) {
                    for (const atom of graph.atoms) {
                        if (nodes.size < KnowledgeExplorerWidget.MAX_NODES || nodes.has(keyOf(atom))) {
                            add(atom).properties.graph = graph.name;
                        }
                    }
                    for (const relationship of graph.relationships) {
                        connect(relationship.source, relationship.target, relationship.type, relationship.strength);
                    }
                }
            } catch (error) {
                console.warn('Knowledge graphs could not be read; showing the AtomSpace only:', error);
            }

            this.knowledgeGraph = { nodes: Array.from(nodes.values()), relationships };
            if (this.selectedNode) {
                this.selectedNode = nodes.get(this.selectedNode.id);
            }
            this.update();
        } catch (error) {
            console.error('Failed to load knowledge graph:', error);
            this.knowledgeGraph = { nodes: [], relationships: [] };
            this.loadError = String(error);
            this.update();
        }
    }

    protected totalAtoms = 0;
    protected loadError: string | undefined;

    /**
     * Search the AtomSpace as it is now (not only the nodes on screen): atoms
     * whose name, type or metadata contain every word of the query. Relevance is
     * the share of results whose name itself matches.
     */
    protected async searchKnowledge(query: string): Promise<void> {
        if (!query.trim()) return;

        try {
            const words = query.toLowerCase().split(/\s+/).filter(Boolean);
            const atoms = await this.openCogService.queryAtoms({});
            const text = (atom: Atom) => `${atom.name ?? ''} ${atom.type} ${JSON.stringify(atom.metadata ?? {})}`.toLowerCase();
            const matches = atoms.filter(atom => words.every(word => text(atom).includes(word)));
            const known = new Map((this.knowledgeGraph?.nodes || []).map(node => [node.id, node]));
            const results = matches.slice(0, 100).map((atom, i) =>
                known.get(atom.id ?? `${atom.type}:${atom.name ?? ''}`) ?? this.toNode(atom, `${atom.type}:${atom.name ?? i}`));
            const nameHits = matches.filter(atom => words.every(word => (atom.name ?? '').toLowerCase().includes(word))).length;

            const queryResult: QueryResult = {
                query,
                results,
                relevanceScore: matches.length > 0 ? nameHits / matches.length : 0,
                timestamp: new Date().toLocaleTimeString()
            };

            this.queryResults = [queryResult, ...this.queryResults.slice(0, 4)]; // Keep last 5 searches
            this.update();
        } catch (error) {
            console.error('Failed to search knowledge:', error);
        }
    }

    /**
     * Where a node is drawn: on rings around the centre, the best-connected nodes
     * innermost. The same graph always gives the same picture.
     */
    protected nodePositions(): Map<string, { left: number; top: number }> {
        const positions = new Map<string, { left: number; top: number }>();
        const nodes = (this.knowledgeGraph?.nodes || []).slice()
            .sort((a, b) => b.connections.length - a.connections.length || a.id.localeCompare(b.id));
        let placed = 0, ring = 0;
        while (placed < nodes.length) {
            const capacity = ring === 0 ? 1 : ring * 8;
            const count = Math.min(capacity, nodes.length - placed);
            const radius = ring === 0 ? 0 : Math.min(40, ring * 40 / Math.max(1, Math.ceil((Math.sqrt(nodes.length) + 1) / 2)));
            for (let i = 0; i < count; i++) {
                const angle = 2 * Math.PI * i / count + ring * 0.5;
                positions.set(nodes[placed + i].id, { left: 50 + radius * Math.cos(angle), top: 50 + radius * Math.sin(angle) });
            }
            placed += count;
            ring++;
        }
        return positions;
    }

    protected selectNode(node: KnowledgeNode): void {
        this.selectedNode = node;
        this.update();
    }

    protected getNodeIcon(type: string): string {
        switch (type) {
            case 'concept': return 'lightbulb';
            case 'relationship': return 'arrow-both';
            case 'pattern': return 'symbol-pattern';
            case 'file': return 'file';
            case 'function': return 'symbol-function';
            case 'class': return 'symbol-class';
            default: return 'circle-outline';
        }
    }

    protected getStrengthColor(strength: number): string {
        if (strength >= 0.8) return 'strong';
        if (strength >= 0.6) return 'medium';
        return 'weak';
    }

    protected render(): React.ReactNode {
        return (
            <div className='knowledge-explorer-widget'>
                {/* Toolbar */}
                <div className='explorer-toolbar'>
                    <div className='view-controls'>
                        <button 
                            className={`view-button ${this.viewMode === 'graph' ? 'active' : ''}`}
                            onClick={() => { this.viewMode = 'graph'; this.update(); }}
                        >
                            <i className={codicon('graph-scatter')} />
                            Graph
                        </button>
                        <button 
                            className={`view-button ${this.viewMode === 'list' ? 'active' : ''}`}
                            onClick={() => { this.viewMode = 'list'; this.update(); }}
                        >
                            <i className={codicon('list-tree')} />
                            List
                        </button>
                        <button 
                            className={`view-button ${this.viewMode === 'search' ? 'active' : ''}`}
                            onClick={() => { this.viewMode = 'search'; this.update(); }}
                        >
                            <i className={codicon('search')} />
                            Search
                        </button>
                    </div>
                    
                    <div className='search-controls'>
                        <input
                            type='text'
                            placeholder='Search knowledge...'
                            value={this.searchQuery}
                            onChange={(e) => {
                                this.searchQuery = e.target.value;
                                if (e.target.value) {
                                    this.searchKnowledge(e.target.value);
                                }
                                this.update();
                            }}
                            className='search-input'
                        />
                        <button 
                            onClick={() => this.searchKnowledge(this.searchQuery)}
                            className='search-button'
                        >
                            <i className={codicon('search')} />
                        </button>
                    </div>
                </div>

                <div className='explorer-content'>
                    {this.viewMode === 'graph' && this.renderGraphView()}
                    {this.viewMode === 'list' && this.renderListView()}
                    {this.viewMode === 'search' && this.renderSearchView()}
                </div>

                {/* Node Details Panel */}
                {this.selectedNode && this.renderNodeDetails()}
            </div>
        );
    }

    protected renderGraphView(): React.ReactNode {
        if (!this.knowledgeGraph) {
            return (
                <div className='loading-message'>
                    <i className={codicon('loading')} />
                    <span>Loading knowledge graph...</span>
                </div>
            );
        }

        if (this.knowledgeGraph.nodes.length === 0) {
            return (
                <div className='loading-message'>
                    <i className={codicon(this.loadError ? 'error' : 'info')} />
                    <span>{this.loadError ? `The knowledge graph could not be loaded: ${this.loadError}` : 'The AtomSpace holds no atoms yet.'}</span>
                </div>
            );
        }
        const positions = this.nodePositions();

        return (
            <div className='graph-view'>
                <div className='graph-canvas'>
                    <div className='graph-nodes'>
                        {this.knowledgeGraph.nodes.map(node => (
                            <div
                                key={node.id}
                                className={`graph-node ${this.getStrengthColor(node.strength)} ${this.selectedNode?.id === node.id ? 'selected' : ''}`}
                                onClick={() => this.selectNode(node)}
                                style={{
                                    left: `${positions.get(node.id)?.left ?? 50}%`,
                                    top: `${positions.get(node.id)?.top ?? 50}%`
                                }}
                            >
                                <i className={codicon(this.getNodeIcon(node.type))} />
                                <span className='node-label'>{node.name}</span>
                                <div className='node-strength'>
                                    {Math.round(node.strength * 100)}%
                                </div>
                            </div>
                        ))}
                    </div>
                </div>
            </div>
        );
    }

    protected renderListView(): React.ReactNode {
        if (!this.knowledgeGraph) return null;

        return (
            <div className='list-view'>
                <div className='nodes-list'>
                    {this.knowledgeGraph.nodes.map(node => (
                        <div
                            key={node.id}
                            className={`node-item ${this.selectedNode?.id === node.id ? 'selected' : ''}`}
                            onClick={() => this.selectNode(node)}
                        >
                            <div className='node-header'>
                                <div className='node-info'>
                                    <i className={codicon(this.getNodeIcon(node.type))} />
                                    <span className='node-name'>{node.name}</span>
                                    <span className='node-type'>{node.type}</span>
                                </div>
                                <div className='node-metrics'>
                                    <span className={`strength ${this.getStrengthColor(node.strength)}`}>
                                        {Math.round(node.strength * 100)}%
                                    </span>
                                    <span className='confidence'>
                                        {Math.round(node.confidence * 100)}%
                                    </span>
                                </div>
                            </div>
                            {node.description && (
                                <p className='node-description'>{node.description}</p>
                            )}
                            <div className='node-connections'>
                                <i className={codicon('references')} />
                                {node.connections.length} connections
                            </div>
                        </div>
                    ))}
                </div>
            </div>
        );
    }

    protected renderSearchView(): React.ReactNode {
        return (
            <div className='search-view'>
                {this.queryResults.length === 0 ? (
                    <div className='no-results'>
                        <i className={codicon('search')} />
                        <span>Enter a search query to explore knowledge</span>
                    </div>
                ) : (
                    <div className='search-results'>
                        {this.queryResults.map((result, index) => (
                            <div key={index} className='query-result'>
                                <div className='result-header'>
                                    <span className='query-text'>"{result.query}"</span>
                                    <span className='result-meta'>
                                        {result.results.length} results • {result.timestamp}
                                    </span>
                                </div>
                                <div className='result-nodes'>
                                    {result.results.map(node => (
                                        <div
                                            key={node.id}
                                            className='result-node'
                                            onClick={() => this.selectNode(node)}
                                        >
                                            <i className={codicon(this.getNodeIcon(node.type))} />
                                            <span className='node-name'>{node.name}</span>
                                            <span className='node-type'>{node.type}</span>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </div>
        );
    }

    protected renderNodeDetails(): React.ReactNode {
        const node = this.selectedNode!;
        const connectedNodes = this.knowledgeGraph?.nodes.filter(n => 
            node.connections.includes(n.id)
        ) || [];

        return (
            <div className='node-details-panel'>
                <div className='details-header'>
                    <h3>
                        <i className={codicon(this.getNodeIcon(node.type))} />
                        {node.name}
                    </h3>
                    <button 
                        className='close-button'
                        onClick={() => { this.selectedNode = undefined; this.update(); }}
                    >
                        <i className={codicon('close')} />
                    </button>
                </div>

                <div className='details-content'>
                    <div className='node-metrics'>
                        <div className='metric'>
                            <span className='label'>Strength:</span>
                            <span className={`value ${this.getStrengthColor(node.strength)}`}>
                                {Math.round(node.strength * 100)}%
                            </span>
                        </div>
                        <div className='metric'>
                            <span className='label'>Confidence:</span>
                            <span className='value'>{Math.round(node.confidence * 100)}%</span>
                        </div>
                        <div className='metric'>
                            <span className='label'>Type:</span>
                            <span className='value'>{node.type}</span>
                        </div>
                    </div>

                    {node.description && (
                        <div className='node-description'>
                            <h4>Description</h4>
                            <p>{node.description}</p>
                        </div>
                    )}

                    <div className='node-properties'>
                        <h4>Properties</h4>
                        <div className='properties-list'>
                            {Object.entries(node.properties).map(([key, value]) => (
                                <div key={key} className='property-item'>
                                    <span className='property-key'>{key}:</span>
                                    <span className='property-value'>{String(value)}</span>
                                </div>
                            ))}
                        </div>
                    </div>

                    {connectedNodes.length > 0 && (
                        <div className='connected-nodes'>
                            <h4>Connected Nodes</h4>
                            <div className='connections-list'>
                                {connectedNodes.map(connectedNode => (
                                    <div
                                        key={connectedNode.id}
                                        className='connection-item'
                                        onClick={() => this.selectNode(connectedNode)}
                                    >
                                        <i className={codicon(this.getNodeIcon(connectedNode.type))} />
                                        <span className='connection-name'>{connectedNode.name}</span>
                                        <span className='connection-type'>{connectedNode.type}</span>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}
                </div>
            </div>
        );
    }

    dispose(): void {
        super.dispose();
        this.toDispose.dispose();
    }
}