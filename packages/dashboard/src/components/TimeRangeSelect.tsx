import { Calendar } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

import { isTimeRange } from '../lib/guards';
import type { TimeRange } from '../types';

// Ranges offered in the sidebar picker (a subset of TIME_RANGE_OPTIONS)
const TIME_RANGE_CHOICES: TimeRange[] = [
  '5m',
  '10m',
  '15m',
  '30m',
  '1h',
  '12h',
  '1d',
  '3d',
  '1w',
  '2w',
  'all',
];

interface TimeRangeSelectProps {
  value: TimeRange;
  onChange: (range: TimeRange) => void;
}

/** Sidebar "Timeline" time-range picker shared by the logs and metrics views */
export function TimeRangeSelect({ value, onChange }: TimeRangeSelectProps) {
  const { t } = useTranslation('filters');

  return (
    <div className="px-2">
      <Select
        value={value}
        onValueChange={(v) => {
          if (isTimeRange(v)) onChange(v);
        }}
      >
        <SelectTrigger className="h-9 w-full">
          <div className="flex items-center gap-2">
            <Calendar className="h-4 w-4 text-muted-foreground" />
            <SelectValue />
          </div>
        </SelectTrigger>
        <SelectContent>
          {TIME_RANGE_CHOICES.map((range) => (
            <SelectItem key={range} value={range}>
              {t(`timeRange.${range}`)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
