import type { MetricDataPoint } from '../types.js';
import { ChannelBuffer } from './channel-buffer.js';

export interface MetricBufferConfig {
    maxDataPointsPerChannel: number;
    maxChannels: number;
}

const DEFAULT_CONFIG: MetricBufferConfig = {
    maxDataPointsPerChannel: parseInt(process.env.MAX_METRICS || '5000', 10),
    maxChannels: parseInt(process.env.MAX_CHANNELS || '10000', 10),
};

/**
 * In-memory buffer for Metrics.
 * Maintains a ring-buffer of the latest metrics per channel for polling.
 */
export class MetricBuffer extends ChannelBuffer<MetricDataPoint> {
    constructor(config: Partial<MetricBufferConfig> = {}) {
        const { maxDataPointsPerChannel, maxChannels } = { ...DEFAULT_CONFIG, ...config };
        super(maxDataPointsPerChannel, maxChannels);
    }
}

let instance: MetricBuffer | null = null;

export function getMetricBuffer(): MetricBuffer {
    if (!instance) {
        instance = new MetricBuffer();
    }

    return instance;
}

export function resetMetricBuffer(): void {
    if (instance) {
        instance.removeAllListeners();
    }

    instance = null;
}
