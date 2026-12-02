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
    DeductiveReasoningService,
    CodeLogicResult,
    LogicIssue,
    ReasoningResult
} from '../common/reasoning-services';
import { PLNReasoningEngine } from './reasoning-engines';
import { ReasoningQuery, Atom } from '../common/opencog-types';

/** A premise read as logic, or a conclusion drawn from two of them. */
export interface DeductiveFact {
    kind: 'subset' | 'member' | 'implies' | 'holds';
    subject: string;
    object: string;
    negated: boolean;
    strength: number;
    confidence: number;
    text: string;
    rule?: string;
    from?: string[];
}

/**
 * Implementation of DeductiveReasoningService using OpenCog PLN reasoning
 */
@injectable()
export class DeductiveReasoningServiceImpl implements DeductiveReasoningService {
    
    constructor(
        @inject(PLNReasoningEngine) private readonly reasoningEngine: PLNReasoningEngine
    ) {}

    async verifyCodeLogic(code: string): Promise<CodeLogicResult> {
        try {
            const analysis = this.analyzeCode(code);

            // Whatever the code asserts as atoms still goes through the engine: a
            // contradiction it derives is an inconsistency in the code's logic.
            const atoms = this.parseCodeToAtoms(code);
            const derived = await this.reasoningEngine.reason({
                type: 'deductive',
                atoms,
                parameters: { verificationMode: true, checkConsistency: true }
            });
            const issues = [...analysis.issues];
            for (const contradiction of this.findContradictions([...atoms, ...(derived.conclusion || [])])) {
                issues.push({
                    type: 'inconsistency',
                    severity: 'high',
                    message: `Logical inconsistency detected: ${contradiction.description}`
                });
            }

            const result: ReasoningResult = { conclusion: derived.conclusion, confidence: analysis.confidence };
            const suggestions = this.generateSuggestions(issues, result);
            return {
                isValid: !issues.some(issue => issue.severity === 'high' || issue.severity === 'critical'),
                confidence: analysis.confidence,
                issues: issues.length > 0 ? issues : undefined,
                suggestions: suggestions.length > 0 ? suggestions : undefined
            };
        } catch (error) {
            return {
                isValid: false,
                confidence: 0,
                issues: [{
                    type: 'logical_error',
                    severity: 'high',
                    message: `Failed to verify code logic: ${error instanceof Error ? error.message : String(error)}`
                }]
            };
        }
    }

    /**
     * Static checks on source text, and how far to trust them.
     *
     * The checks are textual, not a parse: each one is a shape that is wrong in any
     * C-family language (a statement straight after `return`, a condition that can
     * only go one way, an assignment where a comparison was meant). Confidence is how
     * much of the text the checks could read as statements, not a measure of the code.
     */
    protected analyzeCode(code: string): { issues: LogicIssue[]; confidence: number } {
        const issues: LogicIssue[] = [];
        const lines = code.split('\n');
        const stripped = lines.map(line => line.replace(/\/\/.*$/, '').replace(/(['"`])(?:\\.|(?!\1).)*\1/g, '""').trim());
        let statements = 0;
        let understood = 0;

        for (let i = 0; i < stripped.length; i++) {
            const line = stripped[i];
            if (!line) {
                continue;
            }
            statements++;
            if (/^(if|else|for|while|switch|case|default|return|throw|break|continue|const|let|var|function|class|try|catch|finally|async|await|export|import|[{}]|[\w$.\[\]]+\s*(=|\(|\+\+|--|[+\-*/]=))/.test(line)) {
                understood++;
            }

            // A statement directly after an unconditional exit, in the same block.
            if (/^(return|throw)\b.*;$|^(break|continue);$/.test(line) && !/^(if|else|for|while)\b.*[^{]$/.test(stripped[i - 1] || '')) {
                let next = i + 1;
                while (next < stripped.length && !stripped[next]) {
                    next++;
                }
                const following = stripped[next];
                if (following && !/^[})]/.test(following) && !/^(case\b|default\s*:)/.test(following)) {
                    issues.push({
                        type: 'unreachable_code', severity: 'medium', line: next + 1,
                        message: `Statement after '${line.split(/[\s;(]/)[0]}' can never run`
                    });
                }
            }

            const condition = line.match(/\b(?:if|while)\s*\((.*)\)\s*\{?$/)?.[1];
            if (condition !== undefined) {
                const terms = condition.split('&&').map(term => term.trim().replace(/^\((.*)\)$/, '$1'));
                const negated = new Set(terms.filter(term => /^![\w$.]+$/.test(term)).map(term => term.slice(1)));
                const contradictory = terms.find(term => negated.has(term));
                if (contradictory) {
                    issues.push({
                        type: 'inconsistency', severity: 'high', line: i + 1,
                        message: `Condition requires both '${contradictory}' and '!${contradictory}': it is never true`
                    });
                }
                if (/^(true|false|0|1|null|undefined)$/.test(condition.trim()) && !/^while\s*\(\s*(true|1)\s*\)/.test(line)) {
                    issues.push({
                        type: 'logical_error', severity: 'medium', line: i + 1,
                        message: `Condition is the constant '${condition.trim()}'`
                    });
                }
                if (/(^|[^=!<>+\-*/%&|^])=(?!=|>)/.test(condition)) {
                    issues.push({
                        type: 'logical_error', severity: 'high', line: i + 1,
                        message: 'Assignment inside a condition: a comparison (===) was probably meant'
                    });
                }
                const self = condition.match(/([\w$.]+)\s*(===?|!==?|<=?|>=?)\s*([\w$.]+)/);
                if (self && self[1] === self[3] && !/^\d/.test(self[1])) {
                    issues.push({
                        type: 'logical_error', severity: 'medium', line: i + 1,
                        message: `'${self[1]}' is compared with itself`
                    });
                }
            }
        }

        // The same condition twice in one if / else-if chain: the second branch is dead.
        const seen = new Map<string, number>();
        stripped.forEach((line, i) => {
            const chained = line.match(/^\}?\s*else\s+if\s*\((.*)\)\s*\{?$/) || line.match(/^if\s*\((.*)\)\s*\{?$/);
            if (!chained) {
                return;
            }
            if (/^if\b/.test(line)) {
                seen.clear();
            }
            const key = chained[1].replace(/\s+/g, '');
            if (seen.has(key)) {
                issues.push({
                    type: 'unreachable_code', severity: 'medium', line: i + 1,
                    message: `Condition '${chained[1].trim()}' repeats line ${seen.get(key)}: this branch can never run`
                });
            } else {
                seen.set(key, i + 1);
            }
        });

        const confidence = statements === 0 ? 0 : Math.min(0.95, 0.5 + 0.45 * (understood / statements));
        return { issues, confidence };
    }

    async deduceConclusions(premises: any[]): Promise<ReasoningResult> {
        const facts = this.readPremises(premises);
        const derived = this.forwardChain(facts);

        // Atoms the premises carried go through the engine as before.
        const atoms = premises.filter(premise => premise && typeof premise === 'object' && premise.type).map(p => p as Atom);
        const engine = atoms.length > 0
            ? await this.reasoningEngine.reason({ type: 'deductive', atoms, parameters: { deductionMode: 'strict' } })
            : undefined;

        const conclusion = [...derived.map(fact => this.factToAtom(fact)), ...(engine?.conclusion || [])];
        const confidences = [...derived.map(fact => fact.confidence), ...(engine && engine.conclusion?.length ? [engine.confidence] : [])];
        return {
            conclusion,
            confidence: confidences.length ? confidences.reduce((sum, c) => sum + c, 0) / confidences.length : 0,
            explanation: derived.length
                ? derived.map(fact => `${this.describeFact(fact)} (from ${fact.from!.join('; ')})`).join('. ')
                : 'No conclusion follows from the premises',
            metadata: {
                reasoningType: 'deductive',
                premises: facts.length,
                inferenceSteps: derived.length,
                rulesApplied: Array.from(new Set(derived.map(fact => fact.rule!)))
            }
        };
    }

    async checkConsistency(statements: any[]): Promise<{ isConsistent: boolean; conflicts?: any[] }> {
        const atoms = statements.map(stmt => this.convertToAtom(stmt));
        const result = await this.reasoningEngine.reason({
            type: 'deductive',
            atoms,
            parameters: { consistencyCheck: true, findConflicts: true }
        });

        // A contradiction can sit between two statements as given, or only appear
        // once their consequences are drawn: both are looked at.
        const conflicts = this.findContradictions([...atoms, ...(result.conclusion || [])]);

        const facts = this.readPremises(statements);
        const all = [...facts, ...this.forwardChain(facts)];
        for (const fact of all) {
            const opposite = all.find(other => other.kind === fact.kind && other.subject === fact.subject
                && other.object === fact.object && other.negated !== fact.negated);
            if (opposite && !fact.negated) {
                conflicts.push({
                    atoms: [this.factToAtom(fact), this.factToAtom(opposite)],
                    description: `'${this.describeFact(fact)}' and '${this.describeFact(opposite)}' cannot both hold`
                });
            }
        }

        return {
            isConsistent: conflicts.length === 0,
            conflicts: conflicts.length > 0 ? conflicts : undefined
        };
    }

    /**
     * Read natural-language premises as facts: "All X are Y", "No X are Y",
     * "S is (not) (a) X", "If P then Q", or a bare proposition.
     */
    protected readPremises(premises: any[]): DeductiveFact[] {
        const facts: DeductiveFact[] = [];
        const texts = premises.filter(premise => typeof premise === 'string').map(premise => (premise as string).trim().replace(/[.!]+$/, ''));
        // What the conditionals talk about. "the street is wet" inside "if it rains then
        // the street is wet" is a proposition, so the same words asserted on their own
        // are that proposition too, not only a statement about a street.
        const conditionalParts = new Set<string>();
        for (const text of texts) {
            const conditional = text.match(/^if\s+(.+?),?\s+then\s+(.+)$/i);
            if (conditional) {
                conditionalParts.add(this.proposition(conditional[1]));
                conditionalParts.add(this.proposition(conditional[2]));
            }
        }
        for (const text of texts) {
            const base: Pick<DeductiveFact, 'strength' | 'confidence'> = { strength: 1, confidence: 0.9 };
            const negation = text.match(/^(?:not|it is not the case that)\s+(.+)$/i);
            const asserted = this.proposition(negation ? negation[1] : text);
            if (conditionalParts.has(asserted)) {
                facts.push({ kind: 'holds', subject: asserted, object: '', negated: !!negation, text, ...base });
                continue;
            }
            let m: RegExpMatchArray | null;
            if ((m = text.match(/^(?:all|every|each)\s+(.+?)\s+(?:are|is)\s+(?:an?\s+)?(.+)$/i))) {
                facts.push({ kind: 'subset', subject: this.term(m[1]), object: this.term(m[2]), negated: false, text, ...base });
            } else if ((m = text.match(/^no\s+(.+?)\s+(?:are|is)\s+(?:an?\s+)?(.+)$/i))) {
                facts.push({ kind: 'subset', subject: this.term(m[1]), object: this.term(m[2]), negated: true, text, ...base });
            } else if ((m = text.match(/^if\s+(.+?),?\s+then\s+(.+)$/i))) {
                facts.push({ kind: 'implies', subject: this.proposition(m[1]), object: this.proposition(m[2]), negated: false, text, ...base });
            } else if ((m = text.match(/^(.+?)\s+(?:is|are)\s+not\s+(?:an?\s+)?(.+)$/i))) {
                facts.push({ kind: 'member', subject: this.individual(m[1]), object: this.term(m[2]), negated: true, text, ...base });
            } else if ((m = text.match(/^(.+?)\s+(?:is|are)\s+(?:an?\s+)?(.+)$/i))) {
                facts.push({ kind: 'member', subject: this.individual(m[1]), object: this.term(m[2]), negated: false, text, ...base });
            } else if ((m = text.match(/^(?:not|it is not the case that)\s+(.+)$/i))) {
                facts.push({ kind: 'holds', subject: this.proposition(m[1]), object: '', negated: true, text, ...base });
            } else if (text) {
                facts.push({ kind: 'holds', subject: this.proposition(text), object: '', negated: false, text, ...base });
            }
        }
        return facts;
    }

    /** A class or individual, case and number folded: "Humans" and "human" are one term. */
    protected term(text: string): string {
        const words = text.trim().toLowerCase().replace(/^(?:the|an?)\s+/, '').split(/\s+/);
        const last = words[words.length - 1];
        const irregular: Record<string, string> = { men: 'man', women: 'woman', people: 'person', children: 'child', mice: 'mouse' };
        if (irregular[last]) {
            words[words.length - 1] = irregular[last];
        } else if (/ies$/.test(last) && last.length > 4) {
            words[words.length - 1] = last.slice(0, -3) + 'y';
        } else if (/(ch|sh|x|ss)es$/.test(last)) {
            words[words.length - 1] = last.slice(0, -2);
        } else if (/s$/.test(last) && !/(ss|us|is)$/.test(last) && last.length > 3) {
            words[words.length - 1] = last.slice(0, -1);
        }
        return words.join(' ');
    }

    /** A named individual: case folded, never singularised ("Socrates" is not a plural). */
    protected individual(text: string): string {
        return text.trim().toLowerCase().replace(/^the\s+/, '').replace(/\s+/g, ' ');
    }

    protected proposition(text: string): string {
        return text.trim().toLowerCase().replace(/\s+/g, ' ');
    }

    /**
     * Apply the rules until nothing new follows. Returns only what was derived.
     * Truth values combine as in PLN deduction: strengths multiply, and confidence is
     * the weaker premise's, discounted for the inference step.
     */
    protected forwardChain(premises: DeductiveFact[]): DeductiveFact[] {
        const known = [...premises];
        const derived: DeductiveFact[] = [];
        const key = (f: DeductiveFact) => `${f.kind}|${f.subject}|${f.object}|${f.negated}`;
        const seen = new Set(known.map(key));
        const add = (fact: DeductiveFact, rule: string, a: DeductiveFact, b: DeductiveFact) => {
            if (fact.subject === fact.object || seen.has(key(fact))) {
                return false;
            }
            fact.rule = rule;
            fact.from = [a.text, b.text];
            fact.strength = a.strength * b.strength;
            fact.confidence = Math.min(a.confidence, b.confidence) * 0.9;
            fact.text = this.describeFact(fact);
            seen.add(key(fact));
            known.push(fact);
            derived.push(fact);
            return true;
        };

        let changed = true;
        for (let round = 0; changed && round < 50; round++) {
            changed = false;
            for (const a of [...known]) {
                for (const b of [...known]) {
                    const blank = { strength: 1, confidence: 1, text: '' };
                    // S is X, all X are Y  =>  S is Y        (and "no X are Y" => S is not Y)
                    if (a.kind === 'member' && !a.negated && b.kind === 'subset' && a.object === b.subject) {
                        changed = add({ ...blank, kind: 'member', subject: a.subject, object: b.object, negated: b.negated },
                            b.negated ? 'celarent' : 'barbara', a, b) || changed;
                    }
                    // all X are Y, all Y are Z  =>  all X are Z  (and "no Y are Z" => no X are Z)
                    if (a.kind === 'subset' && !a.negated && b.kind === 'subset' && a.object === b.subject) {
                        changed = add({ ...blank, kind: 'subset', subject: a.subject, object: b.object, negated: b.negated },
                            'hypothetical-syllogism', a, b) || changed;
                    }
                    // S is not Y, all X are Y  =>  S is not X
                    if (a.kind === 'member' && a.negated && b.kind === 'subset' && !b.negated && a.object === b.object) {
                        changed = add({ ...blank, kind: 'member', subject: a.subject, object: b.subject, negated: true },
                            'modus-tollens', a, b) || changed;
                    }
                    // P, if P then Q  =>  Q
                    if (a.kind === 'holds' && !a.negated && b.kind === 'implies' && a.subject === b.subject) {
                        changed = add({ ...blank, kind: 'holds', subject: b.object, object: '', negated: false },
                            'modus-ponens', a, b) || changed;
                    }
                    // not Q, if P then Q  =>  not P
                    if (a.kind === 'holds' && a.negated && b.kind === 'implies' && a.subject === b.object) {
                        changed = add({ ...blank, kind: 'holds', subject: b.subject, object: '', negated: true },
                            'modus-tollens', a, b) || changed;
                    }
                    // if P then Q, if Q then R  =>  if P then R
                    if (a.kind === 'implies' && b.kind === 'implies' && a.object === b.subject) {
                        changed = add({ ...blank, kind: 'implies', subject: a.subject, object: b.object, negated: false },
                            'hypothetical-syllogism', a, b) || changed;
                    }
                }
            }
        }
        return derived;
    }

    protected describeFact(fact: DeductiveFact): string {
        switch (fact.kind) {
            case 'subset': return `${fact.negated ? 'no' : 'all'} ${fact.subject} are ${fact.object}`;
            case 'member': return `${fact.subject} is ${fact.negated ? 'not ' : ''}${fact.object}`;
            case 'implies': return `if ${fact.subject} then ${fact.object}`;
            default: return `${fact.negated ? 'not ' : ''}${fact.subject}`;
        }
    }

    protected factToAtom(fact: DeductiveFact): Atom {
        const truthValue = { strength: fact.strength, confidence: fact.confidence };
        const concept = (name: string): Atom => ({ type: 'ConceptNode', name });
        let atom: Atom;
        switch (fact.kind) {
            case 'subset':
            case 'member':
                atom = { type: 'InheritanceLink', name: `${fact.subject} -> ${fact.object}`, outgoing: [concept(fact.subject), concept(fact.object)] };
                break;
            case 'implies':
                atom = { type: 'ImplicationLink', name: `${fact.subject} => ${fact.object}`, outgoing: [concept(fact.subject), concept(fact.object)] };
                break;
            default:
                atom = concept(fact.subject);
        }
        return fact.negated
            ? { type: 'NotLink', name: this.describeFact(fact), outgoing: [atom], truthValue }
            : { ...atom, name: fact.kind === 'holds' ? fact.subject : this.describeFact(fact), truthValue };
    }

    /**
     * Parse code into logical atoms for reasoning
     */
    private parseCodeToAtoms(code: string): Atom[] {
        const atoms: Atom[] = [];
        
        // Simple code parsing - in practice would use AST parsing
        const lines = code.split('\n').map(line => line.trim()).filter(line => line.length > 0);
        
        for (const line of lines) {
            if (line.includes('if')) {
                atoms.push(this.createConditionalAtom(line));
            } else if (line.includes('return')) {
                atoms.push(this.createReturnAtom(line));
            } else if (line.includes('=') && !line.includes('==')) {
                atoms.push(this.createAssignmentAtom(line));
            }
        }
        
        return atoms;
    }

    /**
     * Create conditional atom from if statement
     */
    private createConditionalAtom(line: string): Atom {
        const condition = line.match(/if\s*\((.*?)\)/)?.[1] || 'unknown';
        
        return {
            type: 'ImplicationLink',
            name: `conditional_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
            truthValue: { strength: 0.9, confidence: 0.8 },
            outgoing: [
                { 
                    type: 'EvaluationLink', 
                    name: 'condition',
                    outgoing: [{ type: 'ConceptNode', name: condition }]
                },
                { 
                    type: 'EvaluationLink', 
                    name: 'consequence',
                    outgoing: [{ type: 'ConceptNode', name: 'body_execution' }]
                }
            ]
        };
    }

    /**
     * Create return atom from return statement
     */
    private createReturnAtom(line: string): Atom {
        const returnValue = line.match(/return\s+(.*?);?$/)?.[1] || 'unknown';
        
        return {
            type: 'EvaluationLink',
            name: `return_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
            truthValue: { strength: 1.0, confidence: 0.95 },
            outgoing: [
                { type: 'PredicateNode', name: 'returns' },
                { type: 'ConceptNode', name: returnValue }
            ]
        };
    }

    /**
     * Create assignment atom from assignment statement
     */
    private createAssignmentAtom(line: string): Atom {
        const parts = line.split('=').map(p => p.trim());
        if (parts.length >= 2) {
            return {
                type: 'EvaluationLink',
                name: `assignment_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
                truthValue: { strength: 1.0, confidence: 0.9 },
                outgoing: [
                    { type: 'PredicateNode', name: 'assigns' },
                    { type: 'ListLink', outgoing: [
                        { type: 'VariableNode', name: parts[0] },
                        { type: 'ConceptNode', name: parts[1] }
                    ]}
                ]
            };
        }
        
        return {
            type: 'ConceptNode',
            name: 'unknown_assignment',
            truthValue: { strength: 0.1, confidence: 0.1 }
        };
    }

    /**
     * Convert generic premise to atom
     */
    private convertToAtom(premise: any): Atom {
        if (typeof premise === 'string') {
            return {
                type: 'ConceptNode',
                name: premise,
                truthValue: { strength: 0.8, confidence: 0.7 }
            };
        }
        
        if (premise.type && premise.name) {
            return premise as Atom;
        }
        
        return {
            type: 'ConceptNode',
            name: JSON.stringify(premise),
            truthValue: { strength: 0.5, confidence: 0.5 }
        };
    }

    /**
     * Find contradictions in atom set
     */
    private findContradictions(atoms: Atom[]): { atoms: Atom[]; description: string }[] {
        const contradictions: { atoms: Atom[]; description: string }[] = [];
        
        for (let i = 0; i < atoms.length; i++) {
            for (let j = i + 1; j < atoms.length; j++) {
                const atom1 = atoms[i];
                const atom2 = atoms[j];
                
                // Check for direct contradictions
                if (this.areContradictory(atom1, atom2)) {
                    contradictions.push({
                        atoms: [atom1, atom2],
                        description: `Atoms ${atom1.name} and ${atom2.name} are contradictory`
                    });
                }
            }
        }
        
        return contradictions;
    }

    /**
     * Check if two atoms are contradictory
     */
    private areContradictory(atom1: Atom, atom2: Atom): boolean {
        // Simple contradiction check - NotLink vs positive statement
        if (atom1.type === 'NotLink' && atom2.type !== 'NotLink') {
            return atom1.outgoing?.some(child => child.name === atom2.name) || false;
        }
        
        if (atom2.type === 'NotLink' && atom1.type !== 'NotLink') {
            return atom2.outgoing?.some(child => child.name === atom1.name) || false;
        }
        
        // Contradictory truth values
        if (atom1.name === atom2.name && atom1.truthValue && atom2.truthValue) {
            const strength1 = atom1.truthValue.strength;
            const strength2 = atom2.truthValue.strength;
            return Math.abs(strength1 - strength2) > 0.8;
        }
        
        return false;
    }

    /**
     * Generate suggestions based on issues and reasoning results
     */
    private generateSuggestions(issues: LogicIssue[], result: ReasoningResult): string[] {
        const suggestions: string[] = [];
        
        for (const issue of issues) {
            switch (issue.type) {
                case 'logical_error':
                    suggestions.push('Review logical flow and ensure all conditions are properly handled');
                    break;
                case 'inconsistency':
                    suggestions.push('Resolve contradictory statements or conditions');
                    break;
                case 'unreachable_code':
                    suggestions.push('Remove or restructure unreachable code after return statements');
                    break;
                case 'missing_condition':
                    suggestions.push('Add missing conditional checks to improve robustness');
                    break;
            }
        }
        
        // Add general suggestions based on confidence
        if (result.confidence < 0.7) {
            suggestions.push('Consider adding more explicit logical conditions and error handling');
        }
        
        return [...new Set(suggestions)]; // Remove duplicates
    }
}