import { Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

import type { ApiKey } from '../../lib/accounts';
import { ConfirmDialog } from '../ConfirmDialog';

interface KeyListProps {
  keys: ApiKey[];
  showOwner?: boolean;
  onRevoke: (key: ApiKey) => void;
}

/** Keys with what they may do and when they were used, each with a revoke button. */
export function KeyList({ keys, showOwner, onRevoke }: KeyListProps) {
  const { t, i18n } = useTranslation('account');
  const [toRevoke, setToRevoke] = useState<ApiKey | null>(null);

  const date = (value: string) =>
    new Date(value).toLocaleDateString(i18n.language, { dateStyle: 'medium' });

  const describe = (key: ApiKey) =>
    [
      showOwner && key.owner?.name,
      key.expiresAt ? t('keys.expires', { date: date(key.expiresAt) }) : t('keys.neverExpires'),
      key.lastUsedAt ? t('keys.used', { date: date(key.lastUsedAt) }) : t('keys.neverUsed'),
    ]
      .filter(Boolean)
      .join(' · ');

  if (keys.length === 0) {
    return <p className="py-3 text-sm text-muted-foreground">{t('keys.none')}</p>;
  }

  return (
    <>
      <ul className="divide-y divide-border">
        {keys.map((key) => (
          <li key={key.id} className="flex items-center gap-3 py-3">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="truncate text-sm font-medium">{key.name}</span>
                <code className="text-xs text-muted-foreground">{key.start}…</code>
                {key.permissions.map((permission) => (
                  <Badge key={permission} variant="outline">
                    {t(`permissions.${permission === 'write' ? 'write' : 'read'}`)}
                  </Badge>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">{describe(key)}</p>
            </div>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('keys.revokeNamed', { name: key.name })}
              onClick={() => setToRevoke(key)}
            >
              <Trash2 />
            </Button>
          </li>
        ))}
      </ul>
      <ConfirmDialog
        open={toRevoke !== null}
        onOpenChange={(open) => !open && setToRevoke(null)}
        title={t('keys.revokeNamed', { name: toRevoke?.name })}
        description={t('keys.revokeDescription')}
        confirmLabel={t('keys.revoke')}
        onConfirm={() => {
          if (toRevoke) onRevoke(toRevoke);
          setToRevoke(null);
        }}
      />
    </>
  );
}
