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

import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';
import WebSocket = require('ws');

/**
 * Client for the JSON shell of an OpenCog CogServer.
 *
 * The protocol is the one implemented by the server itself, read from its source:
 *
 *  - `opencog/cogserver/server/WebServer.cc`: an HTTP `POST /json` whose body is one
 *    command is evaluated synchronously and answered with `Content-Type: application/json`.
 *    The web port defaults to 18080 (`CogServerMain.cc`, `WEB_PORT`).
 *  - `opencog/persist/json/JSCommands.cc` (atomspace-storage): commands have the form
 *    `AtomSpace.<command>(<args>)`, and every reply is the envelope
 *    `{"content": [{"type":"text", "text": "<result>"}]}`, with `"isError": true` on failure.
 *    `<result>` is `true`, `false`, a version string, or JSON with its newlines replaced by spaces.
 *  - The same shell is served over a websocket at `/json` on the same port. There the connection
 *    stays open; each command sent is answered, in order, by one reply ending in a newline
 *    (observed on a real CogServer; a long reply may arrive as several frames).
 *
 * A `http://` (or `https://`) address uses a connection per command; a `ws://` (or `wss://`)
 * address keeps a websocket open and sends commands down it one at a time.
 *
 * The server admits only as many connections at once as the machine it runs on has CPUs
 * (`opencog/network/SocketManager.cc`); any more wait, unanswered, for one to close. An open
 * websocket holds one of those places, so by default a single websocket is used, and it is
 * closed once it has been idle for a moment.
 */

/** An atom as the server's JSON shell reads and writes it. */
export type WireAtom =
    | { type: string; name: string }
    | { type: string; outgoing: WireAtom[] };

/** A value as the server's JSON shell reads and writes it. */
export interface WireValue {
    type: string;
    value: unknown[];
}

export function isWireNode(atom: WireAtom): atom is { type: string; name: string } {
    return typeof (atom as { name?: unknown }).name === 'string';
}

/** The server refused or could not evaluate a command, or the endpoint is not a CogServer. */
export class CogServerError extends Error {
    constructor(message: string, readonly command?: string) {
        super(message);
        this.name = 'CogServerError';
    }
}

/** The server could not be reached at all. */
export class CogServerUnreachableError extends CogServerError {
    constructor(message: string, command?: string) {
        super(message, command);
        this.name = 'CogServerUnreachableError';
    }
}

export interface CogServerClientOptions {
    /** Milliseconds before a request is abandoned. */
    timeoutMs?: number;
    /** Requests in flight at once; each is its own connection, and its own thread on the server. */
    maxConcurrent?: number;
    /** Websockets used at once when the address is `ws://`. Each holds one of the server's few connection places. Default 1. */
    maxSockets?: number;
    /** Milliseconds a websocket may sit idle before it is closed, giving its place on the server back. Default 1000. */
    idleMs?: number;
}

/**
 * Node names travel inside a parser on the server that is line oriented and replaces newlines
 * in its replies with spaces, so a control character in a name would not survive a round trip.
 * Control characters and `%` are percent-encoded on the way out and decoded on the way back;
 * every other name is sent as it is.
 */
export function encodeNodeName(name: string): string {
    // eslint-disable-next-line no-control-regex
    return name.replace(/[\u0000-\u001f\u007f%]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
}

export function decodeNodeName(name: string): string {
    return name.replace(/%(25|7F|[01][0-9A-F])/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/**
 * The server writes strings with `std::quoted`, which escapes only the quote and the backslash.
 * A control character in a string (the ANSI colour codes in the server's own prompt values, for
 * one) therefore arrives raw, which JSON forbids. Newlines in a reply are replaced by spaces
 * before it is sent, so any control character left is inside a string and can be escaped in place.
 */
function escapeControls(text: string): string {
    // eslint-disable-next-line no-control-regex
    return text.replace(/[\u0000-\u001f]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

function encodeWire(atom: WireAtom): WireAtom {
    return isWireNode(atom)
        ? { type: atom.type, name: encodeNodeName(atom.name) }
        : { type: atom.type, outgoing: atom.outgoing.map(encodeWire) };
}

function decodeWire(atom: WireAtom): WireAtom {
    return isWireNode(atom)
        ? { type: atom.type, name: decodeNodeName(atom.name) }
        : { type: atom.type, outgoing: (atom.outgoing || []).map(decodeWire) };
}

export class CogServerClient {

    readonly baseUrl: string;
    private readonly endpoint: URL;
    private readonly timeoutMs: number;
    private readonly maxConcurrent: number;
    private inFlight = 0;
    private readonly waiting: Array<() => void> = [];
    /** `websocket` for a ws:// address, otherwise `http`. */
    readonly transport: 'http' | 'websocket';
    private readonly sockets: ShellSocket[] = [];
    private readonly idleMs: number;

    constructor(baseUrl: string, options: CogServerClientOptions = {}) {
        let parsed: URL;
        try {
            parsed = new URL(baseUrl);
        } catch {
            throw new CogServerError(`Not a URL: "${baseUrl}". Expected something like http://localhost:18080`);
        }
        if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) {
            throw new CogServerError(`Unsupported protocol "${parsed.protocol}" in "${baseUrl}": the CogServer JSON shell is reached over http or ws`);
        }
        this.transport = parsed.protocol === 'ws:' || parsed.protocol === 'wss:' ? 'websocket' : 'http';
        // URL.origin is "null" for ws: addresses, so the base is put together by hand.
        this.baseUrl = `${parsed.protocol}//${parsed.host}`;
        this.endpoint = new URL('/json', this.baseUrl);
        this.timeoutMs = options.timeoutMs ?? 15000;
        this.maxConcurrent = this.transport === 'websocket'
            ? Math.max(1, Math.min(options.maxSockets ?? 1, options.maxConcurrent ?? 8))
            : Math.max(1, options.maxConcurrent ?? 8);
        this.idleMs = Math.max(0, options.idleMs ?? 1000);
    }

    /** Closes any websockets held open. The client can still be used; it reconnects on the next command. */
    close(): void {
        for (const socket of this.sockets.splice(0)) {
            socket.close();
        }
    }

    // --- commands of JSCommands.cc --------------------------------------------------------

    version(): Promise<string> {
        return this.command('version');
    }

    /** Names of the subtypes of `type`; with `recursive`, of all its descendants. */
    getSubTypes(type: string, recursive = true): Promise<string[]> {
        return this.json<string[]>('getSubTypes', type, recursive);
    }

    /** Every atom of `type`; with `subclass`, of its subtypes too. */
    async getAtoms(type: string, subclass = false): Promise<WireAtom[]> {
        return (await this.json<WireAtom[]>('getAtoms', type, subclass)).map(decodeWire);
    }

    async haveAtom(atom: WireAtom): Promise<boolean> {
        return (await this.command('haveAtom', encodeWire(atom))) === 'true';
    }

    /** Adds the atom, and every atom in its outgoing set, to the AtomSpace. */
    async makeAtom(atom: WireAtom): Promise<void> {
        const reply = await this.command('makeAtom', encodeWire(atom));
        if (reply !== 'true') {
            throw new CogServerError(`makeAtom answered "${reply}"`, 'makeAtom');
        }
    }

    async getIncoming(atom: WireAtom): Promise<WireAtom[]> {
        return (await this.json<WireAtom[]>('getIncoming', encodeWire(atom))).map(decodeWire);
    }

    async getValues(atom: WireAtom): Promise<Array<{ key: WireAtom; value: WireValue | WireAtom }>> {
        const pairs = await this.json<Array<{ key: WireAtom; value: WireValue | WireAtom }>>('getValues', encodeWire(atom));
        return pairs.map(pair => ({ key: decodeWire(pair.key), value: pair.value }));
    }

    /** Sets `value` at `key` on the atom, adding the atom and the key if they are not there. */
    async setValue(atom: WireAtom, key: WireAtom, value: WireValue): Promise<void> {
        // The server finds "key" and then "value" by position, after the atom's own fields.
        const reply = await this.command('setValue', { ...encodeWire(atom), key: encodeWire(key), value });
        if (reply !== 'true') {
            throw new CogServerError(`setValue answered "${reply}"`, 'setValue');
        }
    }

    /**
     * Removes the atom. Without `recursive` the server refuses while another atom holds it in
     * its outgoing set, and the answer is false.
     */
    async extract(atom: WireAtom, recursive = false): Promise<boolean> {
        return (await this.command('extract', encodeWire(atom), recursive)) === 'true';
    }

    /** Number of atoms of each type that has any. */
    reportCounts(): Promise<Record<string, number>> {
        return this.json<Record<string, number>>('reportCounts');
    }

    async execute(atom: WireAtom): Promise<unknown> {
        return this.json<unknown>('execute', encodeWire(atom));
    }

    // --- transport ------------------------------------------------------------------------

    /** Sends one command and returns the text of the reply. */
    async command(name: string, ...args: unknown[]): Promise<string> {
        const line = `AtomSpace.${name}(${args.map(arg => JSON.stringify(arg)).join(', ')})`;
        const body = await this.limited(() => this.transport === 'websocket' ? this.overSocket(line, name) : this.post(line, name));
        let envelope: { content?: Array<{ type?: string; text?: unknown }>; isError?: boolean };
        try {
            envelope = JSON.parse(escapeControls(body.trim()));
        } catch {
            // An error reply quotes the command back without escaping it, so it is not valid JSON.
            const refusal = /^\{"content": \[\{"type":"text", "text": "(Error: [\s\S]*)"\}\], "isError": true\}$/.exec(body.trim());
            if (refusal) {
                throw new CogServerError(`CogServer refused ${name}: ${refusal[1]}`, name);
            }
            throw new CogServerError(
                `${this.endpoint.href} did not answer as a CogServer JSON shell (reply starts: ${JSON.stringify(body.slice(0, 80))})`, name);
        }
        const text = envelope && Array.isArray(envelope.content) ? envelope.content[0]?.text : undefined;
        if (typeof text !== 'string') {
            throw new CogServerError(`${this.endpoint.href} answered without a text result`, name);
        }
        if (envelope.isError) {
            throw new CogServerError(`CogServer refused ${name}: ${text}`, name);
        }
        return text;
    }

    private async json<T>(name: string, ...args: unknown[]): Promise<T> {
        const text = await this.command(name, ...args);
        try {
            return JSON.parse(escapeControls(text.trim())) as T;
        } catch {
            throw new CogServerError(`CogServer answered ${name} with something that is not JSON: ${JSON.stringify(text.slice(0, 80))}`, name);
        }
    }

    private async limited<T>(run: () => Promise<T>): Promise<T> {
        if (this.inFlight >= this.maxConcurrent) {
            await new Promise<void>(resolve => this.waiting.push(resolve));
        } else {
            this.inFlight++;
        }
        try {
            return await run();
        } finally {
            const next = this.waiting.shift();
            if (next) {
                next();
            } else {
                this.inFlight--;
            }
        }
    }

    /** Sends the command down a websocket that has none in flight; `limited` guarantees there is one to be had. */
    private overSocket(line: string, name: string): Promise<string> {
        let socket = this.sockets.find(candidate => candidate.idle);
        if (!socket) {
            socket = new ShellSocket(this.endpoint, this.baseUrl, this.timeoutMs, this.idleMs, dead => {
                const index = this.sockets.indexOf(dead);
                if (index >= 0) {
                    this.sockets.splice(index, 1);
                }
            });
            this.sockets.push(socket);
        }
        return socket.exchange(line, name);
    }

    private post(line: string, name: string): Promise<string> {
        const payload = Buffer.from(line + '\n', 'utf8');
        const transport = this.endpoint.protocol === 'https:' ? https : http;
        return new Promise<string>((resolve, reject) => {
            const request = transport.request(this.endpoint, {
                method: 'POST',
                agent: false,
                headers: {
                    'Content-Type': 'text/plain; charset=utf-8',
                    'Content-Length': payload.length,
                    'Connection': 'close'
                }
            }, response => {
                const chunks: Buffer[] = [];
                response.on('data', (chunk: Buffer) => chunks.push(chunk));
                response.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    if (response.statusCode !== 200) {
                        reject(new CogServerError(`${this.endpoint.href} answered HTTP ${response.statusCode}`, name));
                    } else {
                        resolve(text);
                    }
                });
                response.on('error', error => reject(new CogServerUnreachableError(
                    `Lost the connection to the CogServer at ${this.baseUrl}: ${error.message}`, name)));
            });
            request.setTimeout(this.timeoutMs, () => {
                request.destroy(new Error(`no answer within ${this.timeoutMs} ms`));
            });
            request.on('error', error => reject(new CogServerUnreachableError(
                `Cannot reach the CogServer at ${this.baseUrl}: ${error.message}`, name)));
            request.end(payload);
        });
    }
}

/**
 * One websocket to the JSON shell, carrying one command at a time: the reply to a command is
 * whatever arrives up to the next newline, so a second command is not sent until it has.
 */
class ShellSocket {
    private socket?: WebSocket;
    private opening?: Promise<WebSocket>;
    private buffer = '';
    private pending?: { resolve: (reply: string) => void; reject: (error: Error) => void; name: string; timer: NodeJS.Timeout };
    private closed = false;
    private idleTimer?: NodeJS.Timeout;

    constructor(
        private readonly endpoint: URL,
        private readonly baseUrl: string,
        private readonly timeoutMs: number,
        private readonly idleMs: number,
        private readonly onDead: (socket: ShellSocket) => void
    ) { }

    get idle(): boolean {
        return !this.pending && !this.closed;
    }

    close(): void {
        this.fail(new CogServerUnreachableError(`The connection to the CogServer at ${this.baseUrl} was closed`));
    }

    async exchange(line: string, name: string): Promise<string> {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = undefined;
        }
        const reply = new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => this.fail(new CogServerUnreachableError(this.socket
                ? `The CogServer at ${this.baseUrl} gave no answer to ${name} within ${this.timeoutMs} ms`
                : `The CogServer at ${this.baseUrl} did not accept a connection within ${this.timeoutMs} ms. `
                    + 'It admits only as many connections at once as it has CPUs; others may be holding them', name)),
                this.timeoutMs);
            this.pending = { resolve, reject, name, timer };
        });
        // The failure may come before the caller is handed the promise; it is still the caller's to handle.
        reply.catch(() => undefined);
        try {
            // No newline is added: the shell evaluates the frame as it is, and an error reply quotes the
            // command back, so a newline in it would end up inside the reply.
            (await this.open(name)).send(line);
        } catch (error) {
            this.fail(error instanceof CogServerError ? error : new CogServerUnreachableError(
                `Cannot reach the CogServer at ${this.baseUrl}: ${(error as Error).message}`, name));
        }
        return reply;
    }

    private open(name: string): Promise<WebSocket> {
        if (this.socket) {
            return Promise.resolve(this.socket);
        }
        if (!this.opening) {
            this.opening = new Promise<WebSocket>((resolve, reject) => {
                // The shell runs commands as they arrive; a proxy has no part in a local protocol like this.
                const socket = new WebSocket(this.endpoint.href, { handshakeTimeout: this.timeoutMs, perMessageDeflate: false });
                socket.on('open', () => {
                    this.socket = socket;
                    resolve(socket);
                });
                socket.on('message', (data: WebSocket.RawData) => this.receive(data.toString()));
                socket.on('unexpected-response', (_request, response) => {
                    const refused = new CogServerError(`${this.endpoint.href} is not a CogServer JSON websocket (HTTP ${response.statusCode})`, name);
                    reject(refused);
                    this.fail(refused);
                    socket.terminate();
                });
                socket.on('error', error => {
                    const unreachable = new CogServerUnreachableError(`Cannot reach the CogServer at ${this.baseUrl}: ${error.message}`, name);
                    reject(unreachable);
                    this.fail(unreachable);
                });
                socket.on('close', () => this.fail(new CogServerUnreachableError(
                    `Lost the connection to the CogServer at ${this.baseUrl}`, this.pending?.name)));
            });
        }
        return this.opening;
    }

    private receive(text: string): void {
        this.buffer += text;
        const end = this.buffer.indexOf('\n');
        if (end < 0 || !this.pending) {
            return;
        }
        const reply = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        const { resolve, timer } = this.pending;
        this.pending = undefined;
        clearTimeout(timer);
        // Give the place on the server back if nothing follows soon.
        this.idleTimer = setTimeout(() => {
            if (!this.pending) {
                this.close();
            }
        }, this.idleMs);
        this.idleTimer.unref();
        resolve(reply);
    }

    /** Ends the socket: a reply can no longer be matched to its command once one has gone astray. */
    private fail(error: Error): void {
        if (this.closed) {
            return;
        }
        this.closed = true;
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
        }
        this.onDead(this);
        if (this.pending) {
            clearTimeout(this.pending.timer);
            this.pending.reject(error);
            this.pending = undefined;
        }
        if (this.socket) {
            this.socket.terminate();
        } else if (this.opening) {
            this.opening.then(socket => socket.terminate(), () => undefined);
        }
    }
}
