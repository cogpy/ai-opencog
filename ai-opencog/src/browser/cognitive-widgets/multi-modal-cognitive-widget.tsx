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

import { Message } from '@theia/core/shared/@lumino/messaging';
import { injectable, inject } from '@theia/core/shared/inversify';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { DisposableCollection } from '@theia/core/lib/common/disposable';
import { OpenCogService } from '../../common';
import * as React from '@theia/core/shared/react';
import {
    MultiModalData,
    MultiModalPatternInput,
    ModalityType,
    TensorData,
    TextData,
    ImageData,
    AudioData
} from '../../common/opencog-types';

const { useState, useEffect, useCallback } = React;

/**
 * Multi-Modal Cognitive Processing Widget for Phase 5 advanced features.
 * Provides interface for processing text, image, audio, and tensor data with 4 DoF.
 */
@injectable()
export class MultiModalCognitiveWidget extends ReactWidget {

    static readonly ID = 'multi-modal-cognitive-widget';
    static readonly LABEL = 'Multi-Modal Cognitive Processing';

    protected readonly toDispose = new DisposableCollection();

    constructor(
        @inject(OpenCogService) protected readonly openCogService: OpenCogService
    ) {
        super();
        this.init();
    }

    protected init(): void {
        this.id = MultiModalCognitiveWidget.ID;
        this.title.label = MultiModalCognitiveWidget.LABEL;
        this.title.caption = 'Multi-modal cognitive processing and pattern recognition';
        this.title.closable = true;
        this.title.iconClass = 'fa fa-brain'; // Brain icon for cognitive processing
        this.update();
    }

    protected onCloseRequest(msg: Message): void {
        this.toDispose.dispose();
        super.onCloseRequest(msg);
    }

    protected render(): React.ReactNode {
        return <MultiModalCognitiveComponent openCogService={this.openCogService} />;
    }
}

interface MultiModalCognitiveComponentProps {
    openCogService: OpenCogService;
}

const MultiModalCognitiveComponent: React.FC<MultiModalCognitiveComponentProps> = ({ openCogService }) => {
    const [selectedModality, setSelectedModality] = useState<ModalityType>('text');
    const [processingData, setProcessingData] = useState<MultiModalData[]>([]);
    const [processingResults, setProcessingResults] = useState<any[]>([]);
    const [isProcessing, setIsProcessing] = useState(false);
    const [stats, setStats] = useState<any>(null);
    const [tensorShape, setTensorShape] = useState<[number, number, number, number]>([1, 28, 28, 1]);
    const [attentionType, setAttentionType] = useState<'spatial' | 'temporal' | 'cross-modal' | 'cognitive'>('cognitive');

    // Load statistics on component mount
    useEffect(() => {
        loadStats();
    }, []);

    const loadStats = useCallback(async () => {
        try {
            const stats = await openCogService.getMultiModalLearningStats();
            setStats(stats);
        } catch (error) {
            console.error('Error loading multi-modal stats:', error);
        }
    }, [openCogService]);

    // What the user supplied: text typed in (or numbers, for a tensor) and a file chosen (for image and audio).
    const [inputText, setInputText] = useState('');
    const [inputFile, setInputFile] = useState<SuppliedFile | undefined>(undefined);
    const [inputError, setInputError] = useState<string | undefined>(undefined);

    const handleFileChosen = useCallback(async (file: File | undefined) => {
        setInputError(undefined);
        if (!file) {
            setInputFile(undefined);
            return;
        }
        try {
            setInputFile(await readSuppliedFile(file));
        } catch (error) {
            setInputFile(undefined);
            setInputError(`The file could not be read: ${String(error)}`);
        }
    }, []);

    const handleAddModalData = useCallback(async () => {
        try {
            const modalData: MultiModalData = {
                id: `modal_${Date.now()}`,
                type: selectedModality,
                content: createModalContent(selectedModality, tensorShape, { text: inputText, file: inputFile }),
                timestamp: Date.now()
            };
            setInputError(undefined);
            setProcessingData(prev => [...prev, modalData]);
        } catch (error) {
            // Nothing is added without the input it would be made of.
            setInputError(error instanceof Error ? error.message : String(error));
        }
    }, [selectedModality, tensorShape, inputText, inputFile]);

    const handleProcessBatch = useCallback(async () => {
        if (processingData.length === 0) return;

        setIsProcessing(true);
        try {
            // Process the multi-modal data
            const processed = await openCogService.processMultiModalBatch(processingData);
            
            // Recognize patterns
            const patterns = await openCogService.recognizeMultiModalPatterns({
                data: processed,
                options: {
                    crossModal: processed.length > 1,
                    fusionStrategy: 'attention',
                    maxResults: 10
                }
            });

            // Analyze context
            const context = await openCogService.analyzeMultiModalContext(processed);

            // Apply attention mechanism
            const attention = await openCogService.applyAttentionMechanism(processed, attentionType);

            setProcessingResults([
                { type: 'Processed Data', data: processed },
                { type: 'Pattern Recognition', data: patterns },
                { type: 'Context Analysis', data: context },
                { type: 'Attention Analysis', data: attention }
            ]);

            // Update stats
            await loadStats();
        } catch (error) {
            console.error('Error processing multi-modal data:', error);
        } finally {
            setIsProcessing(false);
        }
    }, [processingData, openCogService, attentionType, loadStats]);

    const handleClearData = useCallback(() => {
        setProcessingData([]);
        setProcessingResults([]);
    }, []);

    const handleTensorOperation = useCallback(async () => {
        if (processingData.length === 0) return;

        const tensorData = processingData.find(d => d.type === 'tensor');
        if (!tensorData) return;

        setIsProcessing(true);
        try {
            const processed = await openCogService.performTensorOperation(
                tensorData.content as TensorData,
                'attention',
                { attention: 'softmax' }
            );

            setProcessingResults(prev => [...prev, {
                type: 'Tensor Operation Result',
                data: processed
            }]);
        } catch (error) {
            console.error('Error performing tensor operation:', error);
        } finally {
            setIsProcessing(false);
        }
    }, [processingData, openCogService]);

    return (
        <div className="multi-modal-cognitive-container" style={{ padding: '16px', height: '100%', overflow: 'auto' }}>
            <div className="header-section" style={{ marginBottom: '20px' }}>
                <h3 style={{ color: '#007ACC', marginBottom: '8px' }}>
                    🧠 Multi-Modal Cognitive Processing
                </h3>
                <p style={{ fontSize: '14px', color: '#6A6A6A', marginBottom: '16px' }}>
                    Process and analyze text, image, audio, and tensor data with 4 degrees of freedom. 
                    Supports cross-modal pattern recognition and attention mechanisms.
                </p>
                
                {stats && (
                    <div className="stats-section" style={{ 
                        background: '#F8F9FA', 
                        padding: '12px', 
                        borderRadius: '6px',
                        marginBottom: '16px'
                    }}>
                        <h4 style={{ margin: '0 0 8px 0', fontSize: '14px' }}>Processing Statistics</h4>
                        <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', fontSize: '12px' }}>
                            <span>📊 Total Records: {stats.totalMultiModalRecords}</span>
                            <span>🔄 Cross-Modal Patterns: {stats.crossModalPatterns}</span>
                            <span>📈 Text Accuracy: {(stats.processingAccuracy.text * 100).toFixed(1)}%</span>
                            <span>🖼️ Image Accuracy: {(stats.processingAccuracy.image * 100).toFixed(1)}%</span>
                        </div>
                    </div>
                )}
            </div>

            <div className="input-section" style={{ marginBottom: '20px' }}>
                <h4 style={{ marginBottom: '12px', fontSize: '16px' }}>Add Multi-Modal Data</h4>
                
                <div style={{ display: 'flex', gap: '12px', alignItems: 'center', marginBottom: '12px' }}>
                    <label>Modality:</label>
                    <select 
                        value={selectedModality} 
                        onChange={(e) => setSelectedModality(e.target.value as ModalityType)}
                        style={{ padding: '6px 8px', borderRadius: '4px', border: '1px solid #CCC' }}
                    >
                        <option value="text">📝 Text</option>
                        <option value="image">🖼️ Image</option>
                        <option value="audio">🔊 Audio</option>
                        <option value="tensor">🧮 Tensor (4 DoF)</option>
                        <option value="mixed">🔀 Mixed</option>
                    </select>

                    {selectedModality === 'tensor' && (
                        <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                            <label>Shape:</label>
                            <input
                                type="text"
                                value={tensorShape.join(',')}
                                onChange={(e) => {
                                    const values = e.target.value.split(',').map(v => parseInt(v.trim()) || 1);
                                    if (values.length === 4) {
                                        setTensorShape(values as [number, number, number, number]);
                                    }
                                }}
                                placeholder="batch,height,width,channels"
                                style={{ padding: '6px 8px', borderRadius: '4px', border: '1px solid #CCC', width: '150px' }}
                            />
                        </div>
                    )}

                    <button 
                        onClick={handleAddModalData}
                        style={{ 
                            padding: '6px 12px', 
                            backgroundColor: '#007ACC', 
                            color: 'white', 
                            border: 'none', 
                            borderRadius: '4px',
                            cursor: 'pointer'
                        }}
                    >
                        Add Data
                    </button>
                </div>

                <div style={{ display: 'flex', gap: '12px', alignItems: 'flex-start', marginBottom: '12px', flexWrap: 'wrap' }}>
                    {(selectedModality === 'text' || selectedModality === 'tensor' || selectedModality === 'mixed') && (
                        <textarea
                            className="modal-input-text"
                            value={inputText}
                            onChange={(e) => setInputText(e.target.value)}
                            placeholder={selectedModality === 'tensor'
                                ? `${tensorShape.reduce((p, d) => p * d, 1)} numbers, separated by commas or spaces`
                                : 'Text to process'}
                            rows={3}
                            style={{ flex: '1 1 260px', padding: '6px 8px', borderRadius: '4px', border: '1px solid #CCC' }}
                        />
                    )}
                    {(selectedModality === 'image' || selectedModality === 'audio' || selectedModality === 'mixed') && (
                        <input
                            className="modal-input-file"
                            type="file"
                            accept={selectedModality === 'image' ? 'image/*' : selectedModality === 'audio' ? 'audio/*' : 'image/*,audio/*'}
                            onChange={(e) => handleFileChosen(e.target.files?.[0])}
                        />
                    )}
                </div>
                {inputError && (
                    <p className="modal-input-error" style={{ color: '#DC3545', fontSize: '12px', margin: '0 0 12px 0' }}>{inputError}</p>
                )}

                <div style={{ display: 'flex', gap: '12px', alignItems: 'center' }}>
                    <label>Attention Type:</label>
                    <select 
                        value={attentionType} 
                        onChange={(e) => setAttentionType(e.target.value as any)}
                        style={{ padding: '6px 8px', borderRadius: '4px', border: '1px solid #CCC' }}
                    >
                        <option value="spatial">🗺️ Spatial</option>
                        <option value="temporal">⏰ Temporal</option>
                        <option value="cross-modal">🔄 Cross-Modal</option>
                        <option value="cognitive">🧠 Cognitive</option>
                    </select>
                </div>
            </div>

            <div className="data-section" style={{ marginBottom: '20px' }}>
                <h4 style={{ marginBottom: '12px', fontSize: '16px' }}>
                    Current Data ({processingData.length} items)
                </h4>
                
                {processingData.length > 0 ? (
                    <div style={{ 
                        background: '#F8F9FA', 
                        padding: '12px', 
                        borderRadius: '6px',
                        maxHeight: '150px',
                        overflow: 'auto'
                    }}>
                        {processingData.map((data, index) => (
                            <div key={index} style={{ 
                                display: 'flex', 
                                justifyContent: 'space-between', 
                                alignItems: 'center',
                                padding: '8px',
                                borderBottom: index < processingData.length - 1 ? '1px solid #DDD' : 'none'
                            }}>
                                <span>{getModalityIcon(data.type)} {data.type} - {data.id}</span>
                                <span style={{ fontSize: '12px', color: '#666' }}>
                                    {new Date(data.timestamp || 0).toLocaleTimeString()}
                                </span>
                            </div>
                        ))}
                    </div>
                ) : (
                    <p style={{ color: '#999', fontStyle: 'italic' }}>No data added yet</p>
                )}
            </div>

            <div className="actions-section" style={{ marginBottom: '20px' }}>
                <div style={{ display: 'flex', gap: '12px' }}>
                    <button 
                        onClick={handleProcessBatch}
                        disabled={processingData.length === 0 || isProcessing}
                        style={{ 
                            padding: '8px 16px', 
                            backgroundColor: processingData.length > 0 && !isProcessing ? '#28A745' : '#6C757D', 
                            color: 'white', 
                            border: 'none', 
                            borderRadius: '4px',
                            cursor: processingData.length > 0 && !isProcessing ? 'pointer' : 'not-allowed'
                        }}
                    >
                        {isProcessing ? '⏳ Processing...' : '🚀 Process Multi-Modal Data'}
                    </button>

                    <button 
                        onClick={handleTensorOperation}
                        disabled={!processingData.some(d => d.type === 'tensor') || isProcessing}
                        style={{ 
                            padding: '8px 16px', 
                            backgroundColor: processingData.some(d => d.type === 'tensor') && !isProcessing ? '#FD7E14' : '#6C757D', 
                            color: 'white', 
                            border: 'none', 
                            borderRadius: '4px',
                            cursor: processingData.some(d => d.type === 'tensor') && !isProcessing ? 'pointer' : 'not-allowed'
                        }}
                    >
                        🧮 Tensor Operation
                    </button>

                    <button 
                        onClick={handleClearData}
                        style={{ 
                            padding: '8px 16px', 
                            backgroundColor: '#DC3545', 
                            color: 'white', 
                            border: 'none', 
                            borderRadius: '4px',
                            cursor: 'pointer'
                        }}
                    >
                        🗑️ Clear Data
                    </button>
                </div>
            </div>

            <div className="results-section">
                <h4 style={{ marginBottom: '12px', fontSize: '16px' }}>
                    Processing Results ({processingResults.length})
                </h4>
                
                {processingResults.length > 0 ? (
                    <div style={{ maxHeight: '400px', overflow: 'auto' }}>
                        {processingResults.map((result, index) => (
                            <div key={index} style={{ 
                                marginBottom: '16px',
                                background: '#FFFFFF',
                                border: '1px solid #DDD',
                                borderRadius: '6px',
                                padding: '12px'
                            }}>
                                <h5 style={{ 
                                    margin: '0 0 8px 0', 
                                    fontSize: '14px', 
                                    color: '#495057',
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '8px'
                                }}>
                                    {getResultIcon(result.type)} {result.type}
                                </h5>
                                <pre style={{ 
                                    background: '#F8F9FA', 
                                    padding: '8px', 
                                    borderRadius: '4px',
                                    fontSize: '11px',
                                    overflow: 'auto',
                                    maxHeight: '200px',
                                    whiteSpace: 'pre-wrap'
                                }}>
                                    {JSON.stringify(result.data, null, 2)}
                                </pre>
                            </div>
                        ))}
                    </div>
                ) : (
                    <p style={{ color: '#999', fontStyle: 'italic' }}>No processing results yet</p>
                )}
            </div>
        </div>
    );
};

// Helper functions

/** A file the user chose, read into the page. */
export interface SuppliedFile {
    name: string;
    mime: string;
    dataUrl: string;
    width?: number;
    height?: number;
    duration?: number;
}

const IMAGE_FORMATS = ['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp'] as const;
const AUDIO_FORMATS = ['wav', 'mp3', 'ogg', 'flac', 'aac'] as const;

function formatOf<T extends string>(file: SuppliedFile, formats: readonly T[], aliases: Record<string, T> = {}): T | undefined {
    const candidates = [file.name.split('.').pop() || '', file.mime.split('/').pop() || ''].map(c => c.toLowerCase().replace('+xml', ''));
    for (const candidate of candidates) {
        const format = aliases[candidate] ?? (formats as readonly string[]).find(f => f === candidate);
        if (format) {
            return format as T;
        }
    }
    return undefined;
}

/** Read a chosen file as a data URL, with an image's dimensions or an audio file's duration where the browser can tell. */
export async function readSuppliedFile(file: File): Promise<SuppliedFile> {
    const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
    });
    const supplied: SuppliedFile = { name: file.name, mime: file.type, dataUrl };
    const measured = (probe: (done: () => void) => void) => new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 2000);
        probe(() => { clearTimeout(timer); resolve(); });
    });
    if (file.type.startsWith('image/') && typeof Image !== 'undefined') {
        await measured(done => {
            const image = new Image();
            image.onload = () => { supplied.width = image.naturalWidth; supplied.height = image.naturalHeight; done(); };
            image.onerror = done;
            image.src = dataUrl;
        });
    } else if (file.type.startsWith('audio/') && typeof Audio !== 'undefined') {
        await measured(done => {
            const audio = new Audio();
            audio.onloadedmetadata = () => { if (isFinite(audio.duration)) { supplied.duration = audio.duration; } done(); };
            audio.onerror = done;
            audio.src = dataUrl;
        });
    }
    return supplied;
}

/**
 * The content of one item, made only from what the user supplied. Throws, naming
 * what is missing, when the modality's input has not been given: no sample or
 * random data stands in for it.
 */
export function createModalContent(
    modality: ModalityType,
    tensorShape: [number, number, number, number],
    input: { text?: string; file?: SuppliedFile } = {}
): any {
    const text = (input.text || '').trim();
    const file = input.file;
    switch (modality) {
        case 'text':
            if (!text) {
                throw new Error('Type the text to process first.');
            }
            return { text, format: 'plain' as const } as TextData;

        case 'image': {
            if (!file) {
                throw new Error('Choose an image file first.');
            }
            const format = formatOf(file, IMAGE_FORMATS);
            if (!format) {
                throw new Error(`'${file.name}' is not an image format this can process (${IMAGE_FORMATS.join(', ')}).`);
            }
            return { data: file.dataUrl, format, width: file.width, height: file.height, description: file.name } as ImageData;
        }

        case 'audio': {
            if (!file) {
                throw new Error('Choose an audio file first.');
            }
            const format = formatOf(file, AUDIO_FORMATS, { mpeg: 'mp3', 'x-wav': 'wav', wave: 'wav' });
            if (!format) {
                throw new Error(`'${file.name}' is not an audio format this can process (${AUDIO_FORMATS.join(', ')}).`);
            }
            return { data: file.dataUrl, format, duration: file.duration } as AudioData;
        }

        case 'tensor': {
            const totalSize = tensorShape.reduce((product, dim) => product * dim, 1);
            const tokens = text.split(/[\s,;]+/).filter(Boolean);
            const values = tokens.map(Number);
            if (tokens.length === 0) {
                throw new Error(`Enter the tensor's ${totalSize} values first.`);
            }
            if (values.some(value => !isFinite(value))) {
                throw new Error('A tensor is made of numbers; some of the values entered are not.');
            }
            if (values.length !== totalSize) {
                throw new Error(`Shape ${tensorShape.join('x')} needs ${totalSize} values; ${values.length} were entered.`);
            }
            return {
                data: values,
                shape: tensorShape,
                dtype: 'float32' as const,
                description: `Tensor entered by the user, shape ${tensorShape.join('x')}`
            } as TensorData;
        }

        case 'mixed': {
            const components: Array<{ id: string; type: ModalityType; content: any; timestamp: number }> = [];
            if (text) {
                components.push({ id: `text_${Date.now()}`, type: 'text', content: createModalContent('text', tensorShape, { text }), timestamp: Date.now() });
            }
            if (file) {
                const type: ModalityType = file.mime.startsWith('audio/') ? 'audio' : 'image';
                components.push({ id: `${type}_${Date.now()}`, type, content: createModalContent(type, tensorShape, { file }), timestamp: Date.now() });
            }
            if (components.length === 0) {
                throw new Error('Type some text or choose a file first.');
            }
            return { components, fusionStrategy: 'attention' as const };
        }

        default:
            throw new Error(`Unsupported modality '${modality}'.`);
    }
}

function getModalityIcon(modality: ModalityType): string {
    switch (modality) {
        case 'text': return '📝';
        case 'image': return '🖼️';
        case 'audio': return '🔊';
        case 'tensor': return '🧮';
        case 'mixed': return '🔀';
        default: return '❓';
    }
}

function getResultIcon(resultType: string): string {
    switch (resultType) {
        case 'Processed Data': return '⚙️';
        case 'Pattern Recognition': return '🔍';
        case 'Context Analysis': return '🎯';
        case 'Attention Analysis': return '👁️';
        case 'Tensor Operation Result': return '🧮';
        default: return '📊';
    }
}