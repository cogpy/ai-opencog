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
import {
    InductiveReasoningService,
    PatternGeneralizationInput,
    PatternGeneralizationResult
} from '../common/reasoning-services';
import { PLNReasoningEngine } from './reasoning-engines';
import { ReasoningQuery, Atom } from '../common/opencog-types';

/**
 * Implementation of InductiveReasoningService using OpenCog PLN reasoning
 */
@injectable()
export class InductiveReasoningServiceImpl implements InductiveReasoningService {
    
    constructor(
        @inject(PLNReasoningEngine) private readonly reasoningEngine: PLNReasoningEngine
    ) {}

    async generalizeFromExamples(input: PatternGeneralizationInput): Promise<PatternGeneralizationResult> {
        try {
            // Convert examples to atoms for inductive reasoning
            const atoms = this.convertExamplesToAtoms(input.examples, input.context);
            
            const query: ReasoningQuery = {
                type: 'inductive',
                atoms,
                context: input.context,
                parameters: {
                    domain: input.domain,
                    generalizationLevel: 'moderate'
                }
            };
            
            const result = await this.reasoningEngine.reason(query);
            
            // Extract the most promising pattern
            const pattern = this.extractBestPattern(result.conclusion || []);
            const applicableScenarios = this.identifyApplicableScenarios(pattern, input);
            
            return {
                pattern,
                confidence: result.confidence,
                generalizationStrength: this.calculateGeneralizationStrength(pattern, input.examples),
                applicableScenarios
            };
        } catch (error) {
            return {
                pattern: null,
                confidence: 0,
                generalizationStrength: 0,
                applicableScenarios: []
            };
        }
    }

    async generateCodeFromPatterns(patterns: any[], context?: string): Promise<{ code: string; confidence: number }> {
        try {
            const language = this.detectLanguage(context);
            const descriptors = patterns.filter(p => p && typeof p === 'object' && !(p.type && p.name && p.outgoing));
            const atomPatterns = patterns.filter(p => !descriptors.includes(p));

            // Pattern descriptors ({ type: 'function', pattern: 'getter' }, ...) are
            // synthesised directly; each one understood counts toward the confidence.
            const synthesis = this.synthesizeFromDescriptors(descriptors, language, context);

            // Patterns given as atoms are generalised by the engine, as before.
            let engineCode = '';
            let engineConfidence: number | undefined;
            if (atomPatterns.length > 0) {
                const result = await this.reasoningEngine.reason({
                    type: 'inductive',
                    atoms: atomPatterns.map(p => this.convertPatternToAtom(p)),
                    context,
                    parameters: { codeGeneration: true, targetLanguage: language }
                });
                if ((result.conclusion || []).length > 0) {
                    engineCode = this.synthesizeCodeFromAtoms(result.conclusion!, context);
                    engineConfidence = result.confidence;
                }
            }

            const code = [synthesis.code, engineCode].filter(Boolean).join('\n\n');
            if (!code) {
                return { code: '// No patterns found to generate code', confidence: 0 };
            }
            const confidences = [
                ...(descriptors.length ? [0.9 * synthesis.understood / descriptors.length] : []),
                ...(engineConfidence !== undefined ? [engineConfidence] : [])
            ];
            return { code, confidence: confidences.reduce((sum, c) => sum + c, 0) / confidences.length };
        } catch (error) {
            return {
                code: `// Error generating code: ${error instanceof Error ? error.message : String(error)}`,
                confidence: 0
            };
        }
    }

    /**
     * Code from pattern descriptors. `naming` descriptors set how identifiers are
     * written; `function`/`method` descriptors each produce a member; a `class`
     * descriptor, or a context that mentions a class, wraps the members in one.
     */
    protected synthesizeFromDescriptors(descriptors: any[], language: string, context?: string): { code: string; understood: number } {
        let understood = 0;
        const words = (name: string) => String(name).replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[\s_\-]+/).filter(Boolean).map(w => w.toLowerCase());
        const cases: Record<string, (name: string) => string> = {
            camelcase: name => words(name).map((w, i) => i === 0 ? w : w[0].toUpperCase() + w.slice(1)).join(''),
            pascalcase: name => words(name).map(w => w[0].toUpperCase() + w.slice(1)).join(''),
            snake_case: name => words(name).join('_'),
            'kebab-case': name => words(name).join('_')
        };
        let convention = language === 'python' ? 'snake_case' : 'camelcase';
        for (const d of descriptors.filter(d => d.type === 'naming')) {
            const wanted = String(d.convention || d.pattern || '').toLowerCase().replace(/\s+/g, '');
            const key = wanted === 'snakecase' ? 'snake_case' : wanted === 'kebabcase' ? 'kebab-case' : wanted;
            if (cases[key]) {
                convention = key;
                understood++;
            }
        }
        const id = cases[convention];
        const python = language === 'python';
        const typed = language === 'typescript';
        const field = (d: any) => id(d.property || d.field || d.name || 'value');
        const members: string[] = [];
        let className: string | undefined;

        for (const d of descriptors) {
            if (d.type === 'class') {
                className = cases.pascalcase(d.name || d.pattern || 'Generated');
                understood++;
                continue;
            }
            if (d.type !== 'function' && d.type !== 'method') {
                continue;
            }
            const f = field(d);
            const kind = String(d.pattern || d.kind || '').toLowerCase();
            const fn = (name: string, params: string, body: string, prefix = '') => python
                ? `def ${id(name)}(${['self', params].filter(Boolean).join(', ')}):\n    ${body}`
                : `${prefix}${id(name)}(${params}) {\n    ${body}\n}`;
            let member: string | undefined;
            switch (kind) {
                case 'getter':
                    member = fn(`get ${f}`, '', python ? `return self._${f}` : `return this._${f};`);
                    break;
                case 'setter':
                    member = fn(`set ${f}`, typed ? `${f}: unknown` : f, python ? `self._${f} = ${f}` : `this._${f} = ${f};`);
                    break;
                case 'constructor':
                case 'initializer':
                    member = python ? `def __init__(self, ${f}):\n    self._${f} = ${f}` : `constructor(${f}) {\n    this._${f} = ${f};\n}`;
                    break;
                case 'async':
                    member = fn(d.name || `load ${f}`, '', python ? `return await self._load_${f}()` : `return await this._load${cases.pascalcase(f)}();`, 'async ');
                    if (python) { member = 'async ' + member; }
                    break;
                case 'validator':
                case 'predicate':
                    member = fn(`is valid ${f}`, f, python ? `return ${f} is not None` : `return ${f} !== undefined && ${f} !== null;`);
                    break;
                case 'factory':
                    member = python ? `@classmethod\ndef ${id('create')}(cls, *args):\n    return cls(*args)` : `static ${id('create')}(...args) {\n    return new this(...args);\n}`;
                    break;
            }
            if (member) {
                members.push(member);
                understood++;
            }
        }

        if (members.length === 0 && !className) {
            return { code: '', understood };
        }
        const wantsClass = className !== undefined || /\bclass\b/i.test(context || '');
        if (!wantsClass) {
            const standalone = members.map(m => python ? m.replace(/\(self(, )?/, '(') : (/^(async |static )?constructor|^static /.test(m) ? m : m.replace(/^(async )?/, '$1function ')));
            return { code: standalone.join('\n\n'), understood };
        }
        const indent = (text: string) => text.split('\n').map(line => line ? '    ' + line : line).join('\n');
        const name = className || 'Generated';
        const body = members.length ? members.map(indent).join('\n\n') : indent(python ? 'pass' : '');
        return { code: python ? `class ${name}:\n${body}` : `class ${name} {\n${body}\n}`, understood };
    }

    async identifyBestPractices(examples: any[]): Promise<{ practices: string[]; confidence: number }> {
        try {
            // Convert examples to evaluation atoms
            const atoms = examples.map(example => this.convertExampleToEvaluationAtom(example));
            
            const query: ReasoningQuery = {
                type: 'inductive',
                atoms,
                parameters: {
                    practiceIdentification: true,
                    qualityThreshold: 0.7
                }
            };
            
            const result = await this.reasoningEngine.reason(query);
            
            // Extract best practices from patterns
            const practices = this.extractBestPractices(result.conclusion || []);
            
            return {
                practices,
                confidence: result.confidence
            };
        } catch (error) {
            return {
                practices: [],
                confidence: 0
            };
        }
    }

    /**
     * Convert examples to atoms for inductive reasoning
     */
    private convertExamplesToAtoms(examples: any[], context?: string): Atom[] {
        const atoms: Atom[] = [];
        
        for (let i = 0; i < examples.length; i++) {
            const example = examples[i];
            
            if (typeof example === 'string') {
                // Code example
                atoms.push(this.createCodeExampleAtom(example, i));
            } else if (example.input && example.output) {
                // Input-output pair
                atoms.push(this.createIOPairAtom(example.input, example.output, i));
            } else {
                // Generic example
                atoms.push(this.createGenericExampleAtom(example, i));
            }
        }
        
        return atoms;
    }

    /**
     * Create atom from code example
     */
    private createCodeExampleAtom(code: string, index: number): Atom {
        return {
            type: 'EvaluationLink',
            name: `code_example_${index}`,
            truthValue: { strength: 0.8, confidence: 0.8 },
            outgoing: [
                { type: 'PredicateNode', name: 'code_example' },
                { type: 'ConceptNode', name: code.substring(0, 100) } // Truncate for atom name
            ],
            metadata: {
                fullCode: code,
                exampleIndex: index
            }
        };
    }

    /**
     * Create atom from input-output pair
     */
    private createIOPairAtom(input: any, output: any, index: number): Atom {
        return {
            type: 'ImplicationLink',
            name: `io_pair_${index}`,
            truthValue: { strength: 0.9, confidence: 0.85 },
            outgoing: [
                { type: 'ConceptNode', name: JSON.stringify(input) },
                { type: 'ConceptNode', name: JSON.stringify(output) }
            ],
            metadata: {
                input,
                output,
                exampleIndex: index
            }
        };
    }

    /**
     * Create atom from generic example
     */
    private createGenericExampleAtom(example: any, index: number): Atom {
        return {
            type: 'ConceptNode',
            name: `example_${index}`,
            truthValue: { strength: 0.7, confidence: 0.7 },
            metadata: {
                example,
                exampleIndex: index
            }
        };
    }

    /**
     * Extract the best pattern from reasoning conclusions
     */
    private extractBestPattern(conclusions: Atom[]): any {
        if (conclusions.length === 0) {
            return null;
        }
        
        // Find pattern with highest confidence
        let bestPattern = conclusions[0];
        let bestScore = this.calculatePatternScore(bestPattern);
        
        for (const conclusion of conclusions) {
            const score = this.calculatePatternScore(conclusion);
            if (score > bestScore) {
                bestPattern = conclusion;
                bestScore = score;
            }
        }
        
        return this.atomToPattern(bestPattern);
    }

    /**
     * Calculate pattern quality score
     */
    private calculatePatternScore(atom: Atom): number {
        const strength = atom.truthValue?.strength || 0;
        const confidence = atom.truthValue?.confidence || 0;
        const complexity = atom.outgoing?.length || 0;
        
        // Balance between strength, confidence, and complexity
        return (strength * 0.4) + (confidence * 0.4) + Math.min(complexity / 5, 0.2);
    }

    /**
     * Convert atom to pattern representation
     */
    private atomToPattern(atom: Atom): any {
        return {
            type: atom.type,
            name: atom.name,
            structure: this.extractStructure(atom),
            confidence: atom.truthValue?.confidence || 0,
            metadata: atom.metadata
        };
    }

    /**
     * Extract structural information from atom
     */
    private extractStructure(atom: Atom): any {
        if (!atom.outgoing || atom.outgoing.length === 0) {
            return null;
        }
        
        return atom.outgoing.map(child => ({
            type: child.type,
            name: child.name,
            hasChildren: (child.outgoing?.length || 0) > 0
        }));
    }

    /**
     * Identify scenarios where pattern is applicable
     */
    private identifyApplicableScenarios(pattern: any, input: PatternGeneralizationInput): string[] {
        const scenarios: string[] = [];
        
        if (!pattern) {
            return scenarios;
        }
        
        // Based on pattern structure and input context
        if (input.domain) {
            scenarios.push(`${input.domain} domain applications`);
        }
        
        if (input.context) {
            if (input.context.includes('class') || input.context.includes('object')) {
                scenarios.push('Object-oriented programming contexts');
            }
            if (input.context.includes('function') || input.context.includes('method')) {
                scenarios.push('Function definition patterns');
            }
            if (input.context.includes('async') || input.context.includes('promise')) {
                scenarios.push('Asynchronous programming patterns');
            }
        }
        
        // Based on pattern complexity
        const complexity = pattern.structure?.length || 0;
        if (complexity > 3) {
            scenarios.push('Complex logic scenarios');
        } else if (complexity <= 2) {
            scenarios.push('Simple, reusable patterns');
        }
        
        return scenarios;
    }

    /**
     * Calculate generalization strength
     */
    private calculateGeneralizationStrength(pattern: any, examples: any[]): number {
        if (!pattern || examples.length === 0) {
            return 0;
        }
        
        // How well does the pattern generalize across examples?
        const applicableExamples = examples.filter(example => 
            this.patternAppliesTo(pattern, example)
        ).length;
        
        const coverage = applicableExamples / examples.length;
        const complexity = Math.min((pattern.structure?.length || 0) / 5, 1);
        
        // Higher coverage and moderate complexity indicate better generalization
        return (coverage * 0.7) + ((1 - complexity) * 0.3);
    }

    /**
     * Check if pattern applies to example
     */
    private patternAppliesTo(pattern: any, example: any): boolean {
        const tokens = (value: unknown): string[] => {
            const text = typeof value === 'string' ? value : JSON.stringify(value ?? '') || '';
            return text.toLowerCase().split(/[^a-z0-9]+/).filter(token => token.length > 1);
        };
        if (typeof example === 'string' && pattern.name) {
            return example.toLowerCase().includes(pattern.name.toLowerCase().split('_')[0]);
        }
        // A structured example: the pattern applies when the example has the pattern's
        // type, or carries every element of the pattern's structure, or (failing both)
        // most of the words of the pattern's name.
        if (example && typeof example === 'object') {
            if (pattern.type && (example.type === pattern.type || example.kind === pattern.type)) {
                return true;
            }
            const have = new Set(tokens(example));
            if (Array.isArray(pattern.structure) && pattern.structure.length > 0) {
                const parts = pattern.structure.map((part: unknown) => tokens(part));
                return parts.every((part: string[]) => part.length === 0 || part.every(token => have.has(token)));
            }
            const words = tokens(pattern.name).filter(word => !/^\d+$/.test(word));
            if (words.length > 0) {
                return words.filter(word => have.has(word)).length / words.length >= 0.5;
            }
        }
        return false;
    }

    /**
     * Convert pattern to atom
     */
    private convertPatternToAtom(pattern: any): Atom {
        if (pattern.type && pattern.name) {
            return pattern as Atom;
        }
        
        return {
            type: 'ConceptNode',
            name: pattern.name || JSON.stringify(pattern),
            truthValue: { strength: 0.8, confidence: 0.7 },
            metadata: { pattern }
        };
    }

    /**
     * Detect programming language from context
     */
    private detectLanguage(context?: string): string {
        if (!context) return 'javascript';
        
        const ctx = context.toLowerCase();
        if (ctx.includes('typescript') || ctx.includes('.ts')) return 'typescript';
        if (ctx.includes('python') || ctx.includes('.py')) return 'python';
        if (ctx.includes('java') && !ctx.includes('javascript')) return 'java';
        if (ctx.includes('c++') || ctx.includes('.cpp')) return 'cpp';
        if (ctx.includes('c#') || ctx.includes('.cs')) return 'csharp';
        
        return 'javascript';
    }

    /**
     * Synthesize code from reasoning atoms
     */
    private synthesizeCodeFromAtoms(atoms: Atom[], context?: string): string {
        if (atoms.length === 0) {
            return '// No patterns found to generate code';
        }
        
        const language = this.detectLanguage(context);
        const codeBlocks: string[] = [];
        
        for (const atom of atoms) {
            const code = this.atomToCode(atom, language);
            if (code) {
                codeBlocks.push(code);
            }
        }
        
        return codeBlocks.join('\n\n');
    }

    /**
     * Convert atom to code representation
     */
    private atomToCode(atom: Atom, language: string): string {
        switch (atom.type) {
            case 'ImplicationLink':
                return this.generateConditionalCode(atom, language);
            case 'EvaluationLink':
                return this.generateEvaluationCode(atom, language);
            case 'ConceptNode':
                return this.generateConceptCode(atom, language);
            default:
                return `// Generated from ${atom.type}: ${atom.name}`;
        }
    }

    /**
     * Generate conditional code from ImplicationLink
     */
    private generateConditionalCode(atom: Atom, language: string): string {
        const condition = atom.outgoing?.[0]?.name || 'condition';
        const action = atom.outgoing?.[1]?.name || 'action';
        
        switch (language) {
            case 'typescript':
            case 'javascript':
                return `if (${condition}) {\n    ${action};\n}`;
            case 'python':
                return `if ${condition}:\n    ${action}`;
            default:
                return `if (${condition}) { ${action}; }`;
        }
    }

    /**
     * Generate evaluation code
     */
    private generateEvaluationCode(atom: Atom, language: string): string {
        const predicate = atom.outgoing?.[0]?.name || 'evaluate';
        const value = atom.outgoing?.[1]?.name || 'value';
        
        switch (language) {
            case 'typescript':
            case 'javascript':
                return `const result = ${predicate}(${value});`;
            case 'python':
                return `result = ${predicate}(${value})`;
            default:
                return `${predicate}(${value})`;
        }
    }

    /**
     * Generate concept code
     */
    private generateConceptCode(atom: Atom, language: string): string {
        const name = atom.name || 'concept';
        
        switch (language) {
            case 'typescript':
            case 'javascript':
                return `// Concept: ${name}`;
            case 'python':
                return `# Concept: ${name}`;
            default:
                return `/* Concept: ${name} */`;
        }
    }

    /**
     * Convert example to evaluation atom
     */
    private convertExampleToEvaluationAtom(example: any): Atom {
        return {
            type: 'EvaluationLink',
            name: `practice_example_${Date.now()}`,
            truthValue: { strength: 0.8, confidence: 0.8 },
            outgoing: [
                { type: 'PredicateNode', name: 'good_practice' },
                { type: 'ConceptNode', name: JSON.stringify(example) }
            ],
            metadata: { example }
        };
    }

    /**
     * Extract best practices from atoms
     */
    private extractBestPractices(atoms: Atom[]): string[] {
        const practices: string[] = [];
        
        for (const atom of atoms) {
            const practice = this.atomToBestPractice(atom);
            if (practice) {
                practices.push(practice);
            }
        }
        
        return practices;
    }

    /**
     * Convert atom to best practice description
     */
    private atomToBestPractice(atom: Atom): string | null {
        if (atom.type === 'EvaluationLink' && atom.outgoing) {
            const predicate = atom.outgoing[0]?.name;
            
            switch (predicate) {
                case 'good_practice':
                    return 'Follow established coding patterns and conventions';
                case 'error_handling':
                    return 'Always include proper error handling in your code';
                case 'modularity':
                    return 'Break down complex functions into smaller, reusable modules';
                case 'documentation':
                    return 'Document your code with clear comments and type annotations';
                default:
                    return `Apply ${predicate} patterns consistently`;
            }
        }
        
        return null;
    }
}