import { useState, useCallback } from 'react';

// Rows the log list keeps on screen when scrolled to the bottom
const PAGE_SIZE = 10;

/**
 * Scroll position of the log list, plus whether it follows new logs.
 * Scrolling up stops following; reaching the bottom resumes it.
 */
export function useScroll(logCount: number) {
  const [scrollOffset, setScrollOffset] = useState(0);
  const [autoScroll, setAutoScroll] = useState(true);

  const scrollUp = useCallback(() => {
    setAutoScroll(false);
    setScrollOffset(o => Math.max(0, o - 1));
  }, []);

  const scrollDown = useCallback(() => {
    setScrollOffset(o => {
      const maxOffset = Math.max(0, logCount - PAGE_SIZE);

      if (o >= maxOffset - 1) {
        setAutoScroll(true);
      }

      return Math.min(maxOffset, o + 1);
    });
  }, [logCount]);

  const scrollTop = useCallback(() => {
    setAutoScroll(false);
    setScrollOffset(0);
  }, []);

  const scrollBottom = useCallback(() => {
    setAutoScroll(true);
    setScrollOffset(Math.max(0, logCount - PAGE_SIZE));
  }, [logCount]);

  return { scrollOffset, setScrollOffset, autoScroll, setAutoScroll, scrollUp, scrollDown, scrollTop, scrollBottom };
}
