/** Why the last attempt failed. Always present, so screen readers announce changes. */
export function FormError({ children }: { children: string | null }) {
  return (
    <p role="alert" className="text-sm text-destructive empty:hidden">
      {children}
    </p>
  );
}
