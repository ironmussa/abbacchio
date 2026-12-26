import { useId, type ComponentProps } from 'react';

import { Input } from '@/components/ui/input';

interface FieldProps extends ComponentProps<'input'> {
  label: string;
  hint?: string;
}

/** A labelled text input. */
export function Field({ label, hint, ...input }: FieldProps) {
  const id = useId();

  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <Input id={id} aria-describedby={hint ? `${id}-hint` : undefined} {...input} />
      {hint && (
        <p id={`${id}-hint`} className="text-xs text-muted-foreground">
          {hint}
        </p>
      )}
    </div>
  );
}
