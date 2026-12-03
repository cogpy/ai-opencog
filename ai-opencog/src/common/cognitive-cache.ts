/**
 * Copyright (c) 2024 Cognitive Intelligence Ventures.
 * 
 * This program and the accompanying materials are made available under the
 * terms of the Eclipse Public License v. 2.0 which is available at
 * http://www.eclipse.org/legal/epl-2.0.
 * 
 * SPDX-License-Identifier: EPL-2.0
 */

import { injectable } from '@theia/core/shared/inversify';
import { telemetry } from './telemetry';

export interface CacheEntry {
    data: any;
    timestamp: number;
    expiry: number;
    accessCount: number;
    lastAccessed: number;
}

/**
 * Cognitive cache implementation for storing reasoning results, learning patterns, and other cognitive data
 */
@injectable()
export class CognitiveCache {
    private cache = new Map<string, CacheEntry>();
    private readonly defaultTtl: number = 300000; // 5 minutes default TTL
    private readonly maxSize: number = 1000;
    private readonly cleanupInterval: number = 60000; // 1 minute cleanup interval
    private cleanupTimer?: NodeJS.Timeout;
    private hits = 0;
    private misses = 0;

    constructor() {
        this.startCleanupTimer();
    }

    /**
     * Get cached result by key
     */
    async getCachedResult(key: string): Promise<any> {
        const entry = this.cache.get(key);
        if (entry && !this.isExpired(entry)) {
            entry.accessCount++;
            entry.lastAccessed = Date.now();
            this.hits++;
            telemetry.recordCache(true);
            return entry.data;
        }
        
        // Remove expired entry
        if (entry) {
            this.cache.delete(key);
        }
        this.misses++;
        telemetry.recordCache(false);
        
        return null;
    }

    /**
     * Store result in cache with optional TTL
     */
    async setCachedResult(key: string, data: any, ttl?: number): Promise<void> {
        const now = Date.now();
        const expiry = now + (ttl || this.defaultTtl);
        
        // If cache is full, remove least recently used entry
        if (this.cache.size >= this.maxSize) {
            this.evictLeastRecentlyUsed();
        }

        this.cache.set(key, {
            data,
            timestamp: now,
            expiry,
            accessCount: 1,
            lastAccessed: now
        });
    }

    /**
     * Check if cache entry has expired
     */
    private isExpired(entry: CacheEntry): boolean {
        return Date.now() > entry.expiry;
    }

    /**
     * Remove least recently used entry
     */
    private evictLeastRecentlyUsed(): void {
        let oldestKey: string | undefined;
        let oldestTime = Infinity;

        for (const [key, entry] of this.cache.entries()) {
            if (entry.lastAccessed < oldestTime) {
                oldestKey = key;
                oldestTime = entry.lastAccessed;
            }
        }

        if (oldestKey) {
            this.cache.delete(oldestKey);
        }
    }

    /**
     * Start periodic cleanup of expired entries
     */
    private startCleanupTimer(): void {
        this.cleanupTimer = setInterval(() => {
            this.cleanupExpiredEntries();
        }, this.cleanupInterval);
    }

    /**
     * Clean up expired entries
     */
    private cleanupExpiredEntries(): number {
        const now = Date.now();
        let removed = 0;
        for (const [key, entry] of this.cache.entries()) {
            if (now > entry.expiry) {
                this.cache.delete(key);
                removed++;
            }
        }
        return removed;
    }

    private entryBytes(key: string, entry: CacheEntry): number {
        try {
            // UTF-16: two bytes a character of the key and of the serialised value.
            return (key.length + (JSON.stringify(entry.data)?.length ?? 0)) * 2;
        } catch {
            return key.length * 2;
        }
    }

    /** The bytes the cache holds, from the serialised size of each entry. */
    estimateBytes(): number {
        let bytes = 0;
        for (const [key, entry] of this.cache.entries()) {
            bytes += this.entryBytes(key, entry);
        }
        return bytes;
    }

    /**
     * Free memory: expired entries first, then the least recently used, until at
     * least `targetBytes` are freed. A target of 0 removes only what has expired.
     */
    reclaim(targetBytes: number): { itemsRemoved: number; bytesFreed: number } {
        const before = this.estimateBytes();
        let itemsRemoved = this.cleanupExpiredEntries();
        let bytesFreed = before - this.estimateBytes();
        if (bytesFreed < targetBytes) {
            const byAge = Array.from(this.cache.entries()).sort((a, b) => a[1].lastAccessed - b[1].lastAccessed);
            for (const [key, entry] of byAge) {
                if (bytesFreed >= targetBytes) {
                    break;
                }
                bytesFreed += this.entryBytes(key, entry);
                this.cache.delete(key);
                itemsRemoved++;
            }
        }
        return { itemsRemoved, bytesFreed };
    }

    /**
     * Clear all cached entries
     */
    clear(): void {
        this.cache.clear();
    }

    /**
     * Get cache statistics
     */
    getStats(): {
        size: number;
        maxSize: number;
        hitRate: number;
        /** Lookups made so far; the hit rate means nothing while this is 0. */
        lookups: number;
        entries: Array<{ key: string; accessCount: number; age: number; }>;
    } {
        const now = Date.now();
        const entries = Array.from(this.cache.entries()).map(([key, entry]) => ({
            key,
            accessCount: entry.accessCount,
            age: now - entry.timestamp
        }));

        // The share of lookups that found a live entry; 0 before any lookup.
        const lookups = this.hits + this.misses;
        const hitRate = lookups > 0 ? this.hits / lookups : 0;

        return {
            size: this.cache.size,
            maxSize: this.maxSize,
            hitRate,
            lookups,
            entries
        };
    }

    /**
     * Check if key exists in cache and is not expired
     */
    has(key: string): boolean {
        const entry = this.cache.get(key);
        return entry !== undefined && !this.isExpired(entry);
    }

    /**
     * Remove specific cache entry
     */
    delete(key: string): boolean {
        return this.cache.delete(key);
    }

    /**
     * Dispose cleanup timer
     */
    dispose(): void {
        if (this.cleanupTimer) {
            clearInterval(this.cleanupTimer);
            this.cleanupTimer = undefined;
        }
        this.clear();
    }
}