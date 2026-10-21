import React from 'react';
import { Box, Text, useInput } from 'ink';
import TextInput from 'ink-text-input';
import { LOG_LEVELS, type LogLevelNumber } from '../types/index.js';

interface FilterBarProps {
  levelFilter: LogLevelNumber | null;
  search: string;
  onSearchChange: (search: string) => void;
  isSearching: boolean;
  onSearchSubmit: () => void;
  onSearchCancel: () => void;
}

export function FilterBar({
  levelFilter,
  search,
  onSearchChange,
  isSearching,
  onSearchSubmit,
  onSearchCancel,
}: FilterBarProps): React.ReactElement {
  // Handle Escape to cancel search
  useInput((input, key) => {
    if (isSearching && key.escape) {
      onSearchCancel();
    }
  });

  const levelLabel = levelFilter !== null
    ? LOG_LEVELS[levelFilter].toUpperCase()
    : 'ALL';

  return (
    <Box flexDirection="row" paddingX={1} gap={2}>
      <Box>
        <Text dimColor>Level: </Text>
        <Text color="yellow">{levelLabel}+</Text>
      </Box>

      <Box flexGrow={1}>
        {isSearching ? (
          <Box>
            <Text color="cyan">/</Text>
            <TextInput
              value={search}
              onChange={onSearchChange}
              onSubmit={onSearchSubmit}
              placeholder="Search logs... (Enter to confirm, Esc to cancel)"
            />
          </Box>
        ) : search ? (
          <Box>
            <Text dimColor>Search: </Text>
            <Text color="cyan">{search}</Text>
            <Text dimColor> (press / to edit, Esc to clear)</Text>
          </Box>
        ) : null}
      </Box>
    </Box>
  );
}
