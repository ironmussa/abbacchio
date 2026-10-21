import type { TraceSpan } from '../types.js';
import { ChannelBuffer } from './channel-buffer.js';

export interface TraceBufferConfig {
    maxSpansPerChannel: number;
    maxChannels: number;
}

const DEFAULT_CONFIG: TraceBufferConfig = {
    maxSpansPerChannel: parseInt(process.env.MAX_SPANS || '10000', 10),
    maxChannels: parseInt(process.env.MAX_CHANNELS || '10000', 10),
};

/**
 * In-memory buffer for Traces.
 * Stores spans for polling by the dashboard.
 */
export class TraceBuffer extends ChannelBuffer<TraceSpan> {
    constructor(config: Partial<TraceBufferConfig> = {}) {
        const { maxSpansPerChannel, maxChannels } = { ...DEFAULT_CONFIG, ...config };
        super(maxSpansPerChannel, maxChannels);
    }
}

let instance: TraceBuffer | null = null;

export function getTraceBuffer(): TraceBuffer {
    if (!instance) {
        instance = new TraceBuffer();
    }

    return instance;
}

export function resetTraceBuffer(): void {
    if (instance) {
        instance.removeAllListeners();
    }

    instance = null;
}
