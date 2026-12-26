import { Plus } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';

import { listKeys, revokeKey, type SessionUser } from '../../lib/accounts';
import { CreateKeyDialog } from './CreateKeyDialog';
import { KeyList } from './KeyList';
import { SecretDialog, type Secret } from './SecretDialog';
import { useList } from './useList';

/** The person's own keys and, for an admin, those of the other people. */
export function KeysPanel({ user }: { user: SessionUser }) {
  const { t } = useTranslation('account');
  const { items: keys, reload, change } = useList(listKeys);
  const [isCreating, setIsCreating] = useState(false);
  const [secret, setSecret] = useState<Secret | null>(null);

  if (!keys) return null;

  const mine = keys.filter((key) => key.ownerId === user.id);
  const others = keys.filter((key) => key.ownerId !== user.id && key.owner?.role !== 'app');

  return (
    <section className="space-y-6">
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-lg font-semibold">{t('keys.title')}</h1>
          <Button size="sm" onClick={() => setIsCreating(true)}>
            <Plus />
            {t('keys.create')}
          </Button>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">{t('keys.description')}</p>
        <KeyList keys={mine} onRevoke={(key) => change(() => revokeKey(key.id))} />
      </div>
      {user.role === 'admin' && others.length > 0 && (
        <div>
          <h2 className="font-semibold">{t('keys.others')}</h2>
          <KeyList keys={others} showOwner onRevoke={(key) => change(() => revokeKey(key.id))} />
        </div>
      )}
      {isCreating && (
        <CreateKeyDialog
          owner={user}
          onClose={() => setIsCreating(false)}
          onCreated={(value) => {
            setIsCreating(false);
            setSecret({ title: t('secret.key'), description: t('secret.keyOnce'), value });
            reload();
          }}
        />
      )}
      <SecretDialog secret={secret} onClose={() => setSecret(null)} />
    </section>
  );
}
