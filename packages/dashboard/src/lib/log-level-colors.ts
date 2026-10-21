import type { LogLevelLabel } from '../types';

/**
 * Centralized color definitions for log levels.
 * Used across the sidebar filters and table badges for consistency.
 */

// Hex color values for log level chips (medium saturation palette)
export const LOG_LEVEL_HEX: Record<LogLevelLabel, { bg: string; text: string }> = {
  fatal: { bg: '#E57373', text: '#FFFFFF' },  // Medium red-pink - Critical failure
  error: { bg: '#EF5350', text: '#FFFFFF' },  // Soft red - Non-fatal error
  warn:  { bg: '#FFB74D', text: '#000000' },  // Medium amber - Warning
  info:  { bg: '#64B5F6', text: '#FFFFFF' },  // Medium blue - Normal operational
  debug: { bg: '#9E9E9E', text: '#FFFFFF' },  // Medium grey - Diagnostic info
  trace: { bg: '#BDBDBD', text: '#000000' },  // Light grey - Step-by-step execution
};
