import { EventEmitter } from 'events';
import { DEFAULT_CHANNEL } from './log-buffer.js';

/**
 * In-memory per-channel buffer shared by the metric and trace buffers.
 * Keeps the latest `maxPerChannel` items for at most `maxChannels` channels.
 */
export class ChannelBuffer<T extends { channel?: string }> extends EventEmitter {
    private channels: Map<string, T[]> = new Map();
    private maxPerChannel: number;
    private maxChannels: number;

    constructor(maxPerChannel: number, maxChannels: number) {
        super();
        this.maxPerChannel = maxPerChannel;
        this.maxChannels = maxChannels;
    }

    /**
     * Register a channel, evicting the least recently written one at the cap.
     * Map keeps insertion order, so re-inserting on write keeps it LRU-ordered.
     */
    private registerChannel(channel: string): void {
        const existing = this.channels.get(channel);

        if (existing) {
            this.channels.delete(channel);
            this.channels.set(channel, existing);

            return;
        }

        if (this.channels.size >= this.maxChannels) {
            const oldest = this.channels.keys().next().value;

            if (oldest !== undefined) this.channels.delete(oldest);
        }

        this.channels.set(channel, []);
    }

    /**
     * Add a batch of items, grouped by channel.
     */
    addBatch(items: T[]): void {
        if (items.length === 0) return;

        const itemsByChannel = new Map<string, T[]>();

        for (const item of items) {
            const channel = item.channel || DEFAULT_CHANNEL;

            if (!itemsByChannel.has(channel)) {
                itemsByChannel.set(channel, []);
            }

            itemsByChannel.get(channel)!.push(item);
        }

        for (const [channel, channelItems] of itemsByChannel) {
            this.registerChannel(channel);
            const stored = this.channels.get(channel)!;
            stored.push(...channelItems);

            // Keep only the most recent N items
            if (stored.length > this.maxPerChannel) {
                stored.splice(0, stored.length - this.maxPerChannel);
            }
        }
    }

    /**
     * Get all currently buffered items for a channel
     */
    getAll(channel: string = DEFAULT_CHANNEL): T[] {
        return this.channels.get(channel) || [];
    }

    /**
     * Get all channels that have buffered items
     */
    getChannels(): string[] {
        return Array.from(this.channels.keys());
    }
}
