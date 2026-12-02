// *****************************************************************************
// Copyright (C) 2024 Eclipse Foundation and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Container, interfaces } from '@theia/core/shared/inversify';
import { EditorManager } from '@theia/editor/lib/browser/editor-manager';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { PreferenceService } from '@theia/core/lib/browser/preferences/preference-service';
import { MessageService } from '@theia/core/lib/common/message-service';
import { CommandRegistry } from '@theia/core/lib/common/command';
import { KeybindingRegistry } from '@theia/core/lib/browser/keybinding';
import { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import { WidgetManager } from '@theia/core/lib/browser/widget-manager';
import { WebSocketConnectionProvider } from '@theia/core/lib/browser/messaging';
import { ILogger } from '@theia/core/lib/common/logger';
import { TaskWatcher } from '@theia/task/lib/common/task-watcher';
import { TaskService } from '@theia/task/lib/browser/task-service';
import { TerminalService } from '@theia/terminal/lib/browser/base/terminal-service';
import { DebugSessionManager } from '@theia/debug/lib/browser/debug-session-manager';
import { ProblemManager } from '@theia/markers/lib/browser/problem/problem-manager';
import { FileNavigatorContribution } from '@theia/navigator/lib/browser/navigator-contribution';
import { VariableResolverService } from '@theia/variable-resolver/lib/browser';
import { ToolInvocationRegistry, LanguageModelRegistry, LanguageModelService, PromptService } from '@theia/ai-core';
import { ContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { ToolCallChatResponseContentFactory } from '@theia/ai-chat/lib/common/chat-agents';
import { ChatToolRequestService } from '@theia/ai-chat/lib/common/chat-tool-request-service';
import { DefaultResponseContentFactory, ResponseContentMatcherProvider } from '@theia/ai-chat/lib/common/response-content-matcher';

const disposable = () => ({ dispose: () => undefined });
/** An event nobody fires: subscribing returns a disposable. */
const event = () => disposable;

const logger: any = {
    log: () => undefined, trace: () => undefined, debug: () => undefined, info: () => undefined,
    warn: () => undefined, error: () => undefined, fatal: () => undefined,
    setLogLevel: () => undefined, getLogLevel: () => 0, isEnabled: () => true,
    child: () => logger
};

/**
 * Stand-ins for the Theia services this extension injects, under the identifiers the
 * classes really inject (the class or symbol, never a string of the same name).
 */
export function theiaMocks(): Array<[interfaces.ServiceIdentifier<any>, any]> {
    const tools = new Map<string, any>();
    return [
        [EditorManager, {
            all: [], currentEditor: undefined, activeEditor: undefined,
            onCreated: event(), onCurrentEditorChanged: event(), onActiveEditorChanged: event()
        }],
        [WorkspaceService, {
            workspace: { resource: { toString: () => 'file:///test/workspace', path: { toString: () => '/test/workspace' } } },
            roots: Promise.resolve([]), tryGetRoots: () => [],
            onWorkspaceChanged: event(), onWorkspaceLocationChanged: event()
        }],
        [FileService, {
            onDidFilesChange: event(), onDidRunOperation: event(),
            resolve: async () => ({ isDirectory: false, isFile: true, size: 1000, mtime: Date.now() }),
            read: async () => ({ value: 'console.log("test");' }),
            exists: async () => true
        }],
        [PreferenceService, {
            ready: Promise.resolve(), get: (_name: string, fallback?: unknown) => fallback,
            set: async () => undefined, onPreferenceChanged: event()
        }],
        [MessageService, { info: async () => undefined, warn: async () => undefined, error: async () => undefined }],
        [CommandRegistry, {
            onWillExecuteCommand: event(), onDidExecuteCommand: event(),
            executeCommand: async () => undefined, registerCommand: disposable, commands: []
        }],
        [KeybindingRegistry, { registerKeybinding: disposable, onKeybindingsChanged: event() }],
        [ApplicationShell, { addWidget: async () => undefined, activateWidget: async () => undefined, onDidChangeCurrentWidget: event() }],
        [WidgetManager, { getOrCreateWidget: async () => ({ id: 'mock-widget' }) }],
        [WebSocketConnectionProvider, { createProxy: () => new Proxy({}, { get: () => async () => undefined }) }],
        [ILogger, logger],
        [TaskWatcher, { onTaskCreated: event(), onTaskExit: event() }],
        [TaskService, {
            runTask: async () => ({ taskId: 1, config: {} }), getTasks: async () => [],
            getRunningTasks: async () => [], startUserAction: () => 1
        }],
        [TerminalService, { onDidCreateTerminal: event(), onDidChangeCurrentTerminal: event(), all: [] }],
        [DebugSessionManager, {
            onDidStartDebugSession: event(), onDidDestroyDebugSession: event(), onDidChangeBreakpoints: event(),
            start: async () => undefined, sessions: []
        }],
        [ProblemManager, { onDidChangeMarkers: event(), findMarkers: () => [] }],
        [FileNavigatorContribution, {}],
        [VariableResolverService, { resolve: async (value: unknown) => value }],
        // What Theia's base chat agent injects.
        [LanguageModelRegistry, { selectLanguageModel: async () => undefined, getLanguageModels: async () => [], onChange: event() }],
        [LanguageModelService, { sendRequest: async () => ({ text: '' }) }],
        [PromptService, { getResolvedPromptFragment: async () => undefined, getPromptFragment: () => undefined, storeBuiltInPromptFragment: () => undefined }],
        [ChatToolRequestService, { getChatToolRequests: () => [], toChatToolRequests: () => [] }],
        [DefaultResponseContentFactory, { create: (content: string) => ({ kind: 'text', content }) }],
        [ToolCallChatResponseContentFactory, { create: (toolCall: unknown) => ({ kind: 'toolCall', toolCall }) }],
        [ToolInvocationRegistry, {
            registerTool: (tool: any) => { tools.set(tool.id, tool); },
            unregisterAllTools: (provider: string) => { for (const [id, tool] of tools) { if (tool.providerName === provider) { tools.delete(id); } } },
            getAllFunctions: () => Array.from(tools.values()),
            getFunction: (id: string) => tools.get(id),
            onDidChange: event()
        }]
    ];
}

/**
 * A container that fills in a Theia stand-in for anything a spec left unbound.
 * The stand-ins are added on the first `get`, after the spec has made its own
 * bindings, so a spec's own mock always wins.
 */
export function withTheiaMocks(container: Container): Container {
    let filled = false;
    const fill = () => {
        if (filled) {
            return;
        }
        filled = true;
        for (const [identifier, mock] of theiaMocks()) {
            if (!container.isBound(identifier)) {
                container.bind(identifier).toConstantValue(mock);
            }
        }
        if (!container.isBoundNamed(ContributionProvider, ResponseContentMatcherProvider)) {
            container.bind(ContributionProvider).toConstantValue({ getContributions: () => [] })
                .whenTargetNamed(ResponseContentMatcherProvider);
        }
    };
    for (const method of ['get', 'getAll', 'resolve', 'getAsync'] as const) {
        const original = (container as any)[method].bind(container);
        (container as any)[method] = (...args: unknown[]) => { fill(); return original(...args); };
    }
    return container;
}
