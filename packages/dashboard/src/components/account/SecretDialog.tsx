import { Check, Copy } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';

export interface Secret {
  title: string;
  description: string;
  value: string;
}

interface SecretDialogProps {
  secret: Secret | null;
  onClose: () => void;
}

/** Shows a key or temporary password the only time it can be read. */
export function SecretDialog({ secret, onClose }: SecretDialogProps) {
  const { t } = useTranslation('account');
  const [isCopied, setIsCopied] = useState(false);

  const close = () => {
    setIsCopied(false);
    onClose();
  };

  const copy = async () => {
    // Without permission the field stays selected, to copy by hand.
    await navigator.clipboard.writeText(secret?.value ?? '').then(
      () => setIsCopied(true),
      () => setIsCopied(false),
    );
  };

  return (
    <Dialog open={secret !== null} onOpenChange={(open) => !open && close()}>
      {/* A stray click must not lose the only chance to read it. */}
      <DialogContent className="sm:max-w-md" onInteractOutside={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{secret?.title}</DialogTitle>
          <DialogDescription>{secret?.description}</DialogDescription>
        </DialogHeader>
        <div className="flex gap-2">
          <Input
            readOnly
            aria-label={secret?.title}
            value={secret?.value ?? ''}
            className="font-mono"
            onFocus={(e) => e.target.select()}
          />
          <Button variant="outline" onClick={copy}>
            {isCopied ? <Check /> : <Copy />}
            {isCopied ? t('secret.copied') : t('secret.copy')}
          </Button>
        </div>
        <DialogFooter>
          <Button onClick={close}>{t('secret.done')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
