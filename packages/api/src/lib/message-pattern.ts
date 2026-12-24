/**
 * The shape of a message: ids, numbers, quoted values and paths replaced by
 * placeholders, so "user 42 not found" and "user 97 not found" are one problem.
 *
 * `skills/improve-from-telemetry/triage.ts` has its own copy: a skill is
 * installed as loose files and cannot import from this package.
 */
export function messagePattern(msg: string): string {
  return (
    msg
      // Bounded first: a message can carry a whole payload.
      .slice(0, 4000)
      // Serialized errors: keep "Name: message" instead of collapsing the JSON.
      .replace(
        /\{[^{}]*?"message"\s*:\s*"((?:[^"\\]|\\.)*)"[^]*?\}(?=\s|$)/g,
        (whole, message: string) => {
          const name = /"name"\s*:\s*"([^"]+)"/.exec(whole)?.[1];

          return name ? `${name}: ${message}` : message;
        },
      )
      .replace(/%[osdif]\s*/g, '')
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
      .replace(/\b[0-9a-f]{16,}\b/gi, '<hex>')
      .replace(/(["'`]).*?\1/g, '<str>')
      .replace(/(?:[A-Za-z]:)?(?:[\\/]+[\w.-]+){2,}/g, '<path>')
      .replace(/\d+(?:\.\d+)?/g, '<n>')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200)
  );
}
