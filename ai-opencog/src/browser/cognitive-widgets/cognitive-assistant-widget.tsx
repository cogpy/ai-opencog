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
import { EditorManager } from '@theia/editor/lib/browser';
import { IntelligentAssistanceAgent } from '../intelligent-assistance-agent';
import { OpenCogService } from '../../common/opencog-service';
import { Atom } from '../../common/opencog-types';
import { analyzeSource } from '../../common/code-metrics';
import * as React from '@theia/core/shared/react';

export interface ChatMessage {
    id: string;
    type: 'user' | 'assistant' | 'system';
    content: string;
    timestamp: string;
    reasoning?: {
        confidence: number;
        sources: string[];
        cognitiveProcess: string;
    };
    suggestions?: Array<{
        text: string;
        action: string;
        confidence: number;
    }>;
}

export interface AssistantContext {
    currentFile?: string;
    selectedText?: string;
    workspaceContext?: string;
    projectContext?: any;
    recentActivity?: string[];
    userPreferences?: Record<string, any>;
}

@injectable()
export class CognitiveAssistantWidget extends BaseWidget {
    static readonly ID = 'cognitive.assistant';
    static readonly LABEL = nls.localize('theia/ai/cognitive/assistant', 'Cognitive Assistant');

    protected readonly toDispose = new DisposableCollection();
    protected messages: ChatMessage[] = [];
    protected currentInput: string = '';
    protected isProcessing: boolean = false;
    protected context: AssistantContext = {};
    private inputRef = React.createRef<HTMLTextAreaElement>();

    constructor(
        @inject(IntelligentAssistanceAgent) protected readonly assistantAgent: IntelligentAssistanceAgent,
        @inject(OpenCogService) protected readonly openCogService: OpenCogService,
        @inject(EditorManager) protected readonly editorManager: EditorManager
    ) {
        super();
        this.init();
    }

    protected init(): void {
        this.id = CognitiveAssistantWidget.ID;
        this.title.label = CognitiveAssistantWidget.LABEL;
        this.title.caption = CognitiveAssistantWidget.LABEL;
        this.title.iconClass = codicon('hubot');
        this.title.closable = true;

        this.initializeChat();
        this.setupRealTimeContextUpdates();
        this.update();
    }

    protected onActivateRequest(msg: Message): void {
        super.onActivateRequest(msg);
        this.node.focus();
        this.focusInput();
    }

    protected initializeChat(): void {
        const welcomeMessage: ChatMessage = {
            id: 'welcome-1',
            type: 'assistant',
            content: 'Hello! I\'m your cognitive assistant, powered by OpenCog reasoning. I can help you with code analysis, development insights, and intelligent recommendations based on cognitive understanding of your project.',
            timestamp: new Date().toLocaleTimeString(),
            suggestions: [
                { text: 'Analyze current file', action: 'analyze-file', confidence: 1 },
                { text: 'Show code patterns', action: 'show-patterns', confidence: 1 },
                { text: 'Get recommendations', action: 'get-recommendations', confidence: 1 }
            ]
        };
        this.messages = [welcomeMessage];
    }

    protected async handleUserInput(): Promise<void> {
        if (!this.currentInput.trim() || this.isProcessing) return;

        const userMessage: ChatMessage = {
            id: `user-${Date.now()}`,
            type: 'user',
            content: this.currentInput.trim(),
            timestamp: new Date().toLocaleTimeString()
        };

        this.messages = [...this.messages, userMessage];
        const inputText = this.currentInput.trim();
        this.currentInput = '';
        this.isProcessing = true;
        this.update();

        try {
            const assistantResponse = await this.generateAssistantResponse(inputText);
            this.messages = [...this.messages, assistantResponse];
        } catch (error) {
            const errorMessage: ChatMessage = {
                id: `error-${Date.now()}`,
                type: 'system',
                content: 'Sorry, I encountered an error while processing your request. Please try again.',
                timestamp: new Date().toLocaleTimeString()
            };
            this.messages = [...this.messages, errorMessage];
        } finally {
            this.isProcessing = false;
            this.update();
            this.focusInput();
        }
    }

    /** The text and URI of the editor in front, if there is one. */
    protected activeDocument(): { uri: string; text: string } | undefined {
        const editor = this.editorManager.currentEditor?.editor;
        if (!editor) {
            return undefined;
        }
        try {
            return { uri: editor.uri.toString(), text: editor.document.getText() };
        } catch {
            return undefined;
        }
    }

    /**
     * Answer from what the services return for this input: the measured metrics of
     * the open file, the patterns recognised in it, the atoms matching the words of
     * the question, and the reasoner's conclusion. Nothing is said that did not come
     * back from one of those calls.
     */
    protected async generateAssistantResponse(userInput: string): Promise<ChatMessage> {
        const lower = userInput.toLowerCase();
        const document = this.activeDocument();
        const parts: string[] = [];
        const sources: string[] = [];
        const confidences: number[] = [];
        const suggestions: NonNullable<ChatMessage['suggestions']> = [];
        const processes: string[] = [];
        const failures: string[] = [];

        const wantsFile = /analy[sz]|file|code|quality|complex|recommend|review|refactor|security|performance/.test(lower);
        const wantsPatterns = /pattern/.test(lower);

        if (wantsFile || wantsPatterns) {
            if (!document) {
                parts.push('No editor is open, so there is no file to analyse.');
            } else if (wantsFile) {
                const metrics = analyzeSource(document.text);
                const name = document.uri.split('/').pop();
                sources.push('code-metrics');
                processes.push('static-analysis');
                parts.push(`${name}: ${metrics.codeLines} lines of code, ${metrics.functions.length} function(s), cyclomatic complexity ${metrics.cyclomaticComplexity}, deepest nesting ${metrics.maxNesting}, maintainability index ${Math.round(metrics.maintainabilityIndex)}/100.`);
                const complex = metrics.functions.filter(f => f.complexity > 10).sort((x, y) => y.complexity - x.complexity);
                if (complex.length) {
                    parts.push(`Most complex: ${complex.slice(0, 3).map(f => `${f.name}() at line ${f.line} (${f.complexity})`).join(', ')}.`);
                }
                if (metrics.findings.length) {
                    parts.push(`Findings: ${metrics.findings.slice(0, 5).map(f => `line ${f.line}: ${f.message} [${f.kind}, ${f.severity}]`).join('; ')}${metrics.findings.length > 5 ? `; and ${metrics.findings.length - 5} more` : ''}.`);
                } else {
                    parts.push('No security or performance findings.');
                }
            }
            if (document) {
                try {
                    const patterns = await this.openCogService.recognizePatterns({ data: document.text, context: { fileUri: document.uri }, scope: 'file' });
                    sources.push('pattern-recognition');
                    processes.push('pattern-matching');
                    if (patterns.length) {
                        const top = patterns.slice().sort((x, y) => y.confidence - x.confidence).slice(0, 5);
                        parts.push(`Patterns recognised: ${top.map(p => `${this.describePattern(p.pattern)} (${Math.round(p.confidence * 100)}%, ${p.instances?.length ?? 0} instance(s))`).join('; ')}.`);
                        confidences.push(...top.map(p => p.confidence));
                    } else {
                        parts.push('Pattern recognition found no patterns in this file.');
                    }
                } catch (error) {
                    failures.push(`pattern recognition failed (${String(error)})`);
                }
            }
        }

        // Atoms whose name matches a word of the question.
        const words = Array.from(new Set(lower.split(/[^a-z0-9_]+/).filter(word => word.length > 3))).slice(0, 5);
        const matched: Atom[] = [];
        for (const word of words) {
            try {
                for (const atom of await this.openCogService.queryAtoms({ name: word })) {
                    if (!matched.some(m => (m.id ?? m.name) === (atom.id ?? atom.name))) {
                        matched.push(atom);
                    }
                }
            } catch (error) {
                failures.push(`knowledge query failed (${String(error)})`);
                break;
            }
        }
        if (matched.length) {
            sources.push('atomspace');
            parts.push(`Knowledge base: ${matched.slice(0, 5).map(a => `${a.type} ${a.name ?? a.id}`).join(', ')}${matched.length > 5 ? ` and ${matched.length - 5} more` : ''}.`);
        }

        try {
            const result = await this.openCogService.reason({
                type: document && wantsFile ? 'code-analysis' : 'deductive',
                atoms: matched,
                context: { query: userInput, fileUri: document?.uri, code: wantsFile ? document?.text : undefined }
            });
            sources.push('reasoning');
            processes.push(String(result.metadata?.reasoningType ?? (document && wantsFile ? 'code-analysis' : 'deductive')));
            const conclusions = result.conclusion ?? [];
            if (result.explanation) {
                parts.push(result.explanation);
            }
            if (conclusions.length) {
                parts.push(`Conclusion: ${conclusions.slice(0, 5).map(a => a.name ?? a.type).join('; ')}.`);
                confidences.push(result.confidence);
            } else if (!result.explanation) {
                parts.push('The reasoner drew no conclusion from this.');
            }
        } catch (error) {
            failures.push(`reasoning failed (${String(error)})`);
        }

        if (failures.length) {
            parts.push(`Not everything could be checked: ${failures.join('; ')}.`);
        }
        if (parts.length === 0) {
            parts.push('The cognitive services returned nothing for this.');
        }
        if (document && !wantsFile) {
            suggestions.push({ text: 'Analyze current file', action: 'analyze-file', confidence: 1 });
        }
        if (document && !wantsPatterns) {
            suggestions.push({ text: 'Show code patterns', action: 'show-patterns', confidence: 1 });
        }

        return {
            id: `assistant-${Date.now()}`,
            type: 'assistant',
            content: parts.join(' '),
            timestamp: new Date().toLocaleTimeString(),
            // Shown only when a service reported a confidence: the mean of those reported.
            reasoning: confidences.length ? {
                confidence: confidences.reduce((sum, c) => sum + c, 0) / confidences.length,
                sources,
                cognitiveProcess: Array.from(new Set(processes)).join(', ')
            } : undefined,
            suggestions
        };
    }

    protected describePattern(pattern: any): string {
        if (typeof pattern === 'string') {
            return pattern;
        }
        return String(pattern?.name ?? pattern?.type ?? pattern?.description ?? JSON.stringify(pattern)).slice(0, 80);
    }

    protected handleSuggestionClick(suggestion: { text: string; action: string; confidence: number }): void {
        this.currentInput = suggestion.text;
        this.handleUserInput();
    }

    protected focusInput(): void {
        setTimeout(() => {
            if (this.inputRef.current) {
                this.inputRef.current.focus();
            }
        }, 100);
    }

    protected handleKeyDown(event: React.KeyboardEvent): void {
        if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            this.handleUserInput();
        }
    }

    protected render(): React.ReactNode {
        return (
            <div className='cognitive-assistant-widget'>
                {/* Chat Messages */}
                <div className='chat-messages'>
                    {this.messages.map(message => (
                        <div key={message.id} className={`message message-${message.type}`}>
                            <div className='message-header'>
                                <div className='message-sender'>
                                    <i className={codicon(this.getMessageIcon(message.type))} />
                                    <span className='sender-name'>
                                        {message.type === 'user' ? 'You' : 
                                         message.type === 'assistant' ? 'Cognitive Assistant' : 'System'}
                                    </span>
                                </div>
                                <span className='message-time'>{message.timestamp}</span>
                            </div>
                            
                            <div className='message-content'>
                                <p>{message.content}</p>
                                
                                {message.reasoning && (
                                    <div className='reasoning-info'>
                                        <div className='reasoning-header'>
                                            <i className={codicon('lightbulb')} />
                                            <span>Cognitive Reasoning</span>
                                            <span className='confidence'>
                                                {Math.round(message.reasoning.confidence * 100)}% confidence
                                            </span>
                                        </div>
                                        <div className='reasoning-details'>
                                            <div className='reasoning-process'>
                                                Process: {message.reasoning.cognitiveProcess}
                                            </div>
                                            <div className='reasoning-sources'>
                                                Sources: {message.reasoning.sources.join(', ')}
                                            </div>
                                        </div>
                                    </div>
                                )}

                                {message.suggestions && message.suggestions.length > 0 && (
                                    <div className='suggestions'>
                                        <div className='suggestions-header'>
                                            <i className={codicon('lightbulb-autofix')} />
                                            <span>Suggestions</span>
                                        </div>
                                        <div className='suggestions-list'>
                                            {message.suggestions.map((suggestion, index) => (
                                                <button
                                                    key={index}
                                                    className='suggestion-button'
                                                    onClick={() => this.handleSuggestionClick(suggestion)}
                                                >
                                                    <span className='suggestion-text'>{suggestion.text}</span>
                                                    <span className='suggestion-confidence'>
                                                        {Math.round(suggestion.confidence * 100)}%
                                                    </span>
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                )}
                            </div>
                        </div>
                    ))}

                    {this.isProcessing && (
                        <div className='message message-assistant processing'>
                            <div className='message-header'>
                                <div className='message-sender'>
                                    <i className={codicon('hubot')} />
                                    <span className='sender-name'>Cognitive Assistant</span>
                                </div>
                                <span className='message-time'>thinking...</span>
                            </div>
                            <div className='message-content'>
                                <div className='thinking-indicator'>
                                    <i className={codicon('loading')} />
                                    <span>Processing through cognitive reasoning...</span>
                                </div>
                            </div>
                        </div>
                    )}
                </div>

                {/* Input Area */}
                <div className='chat-input'>
                    <div className='input-container'>
                        <textarea
                            ref={this.inputRef}
                            value={this.currentInput}
                            onChange={(e) => {
                                this.currentInput = e.target.value;
                                this.update();
                            }}
                            onKeyDown={(e) => this.handleKeyDown(e)}
                            placeholder='Ask me anything about your code, patterns, or development insights...'
                            className='input-field'
                            rows={3}
                            disabled={this.isProcessing}
                        />
                        <button
                            onClick={() => this.handleUserInput()}
                            disabled={!this.currentInput.trim() || this.isProcessing}
                            className='send-button'
                        >
                            <i className={codicon('send')} />
                        </button>
                    </div>
                </div>

                {/* Context Info */}
                <div className='context-info'>
                    <div className='context-item'>
                        <i className={codicon('file')} />
                        <span>{this.context.currentFile || 'No file selected'}</span>
                    </div>
                    <div className='context-item'>
                        <i className={codicon('brain')} />
                        <span>Cognitive reasoning active</span>
                    </div>
                </div>
            </div>
        );
    }

    protected getMessageIcon(type: string): string {
        switch (type) {
            case 'user': return 'person';
            case 'assistant': return 'hubot';
            case 'system': return 'gear';
            default: return 'comment';
        }
    }

    private setupRealTimeContextUpdates(): void {
        // Listen for active editor changes to update context in real-time
        this.toDispose.push(
            this.editorManager.onCurrentEditorChanged(() => {
                this.updateCurrentContext();
            })
        );

        // Update context immediately if there's an active editor
        this.updateCurrentContext();
    }

    private updateCurrentContext(): void {
        const activeEditor = this.editorManager.currentEditor;
        if (activeEditor && activeEditor.editor) {
            this.context = {
                ...this.context,
                currentFile: activeEditor.editor.uri.path.toString(),
                projectContext: {
                    language: activeEditor.editor.document.languageId,
                    framework: this.detectFramework(activeEditor.editor.uri.path.toString()),
                    dependencies: [] // Could be enhanced to detect actual dependencies
                }
            };
            
            // Update the widget display to reflect the new context
            this.update();
        } else {
            // No active editor, clear file context
            this.context = {
                ...this.context,
                currentFile: undefined,
                projectContext: undefined
            };
            this.update();
        }
    }

    private detectFramework(filePath: string): string | undefined {
        // Simple framework detection based on file patterns
        if (filePath.includes('package.json') || filePath.includes('.ts') || filePath.includes('.js')) {
            return 'Node.js/TypeScript';
        }
        if (filePath.includes('.py')) {
            return 'Python';
        }
        if (filePath.includes('.java')) {
            return 'Java';
        }
        if (filePath.includes('.cpp') || filePath.includes('.c')) {
            return 'C++/C';
        }
        return undefined;
    }

    dispose(): void {
        super.dispose();
        this.toDispose.dispose();
    }
}