import { Plus } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

import {
  createApp,
  deleteAccount,
  listAccounts,
  listKeys,
  revokeKey,
  updateAccount,
  type Account,
  type ApiKey,
} from '../../lib/accounts';
import { ConfirmDialog } from '../ConfirmDialog';
import { CreateKeyDialog } from './CreateKeyDialog';
import { Field } from './Field';
import { FormError } from './FormError';
import { KeyList } from './KeyList';
import { SecretDialog, type Secret } from './SecretDialog';
import { useList } from './useList';
import { useSubmit } from './useSubmit';

interface AppWithKeys {
  app: Account;
  keys: ApiKey[];
}

async function loadApps(): Promise<AppWithKeys[]> {
  const [accounts, keys] = await Promise.all([listAccounts(), listKeys()]);

  return accounts
    .filter((account) => account.role === 'app')
    .map((app) => ({ app, keys: keys.filter((key) => key.ownerId === app.id) }));
}

function NewAppForm({ onCreated }: { onCreated: () => Promise<void> }) {
  const { t } = useTranslation('account');
  const [name, setName] = useState('');

  const { submit, isSending, error } = useSubmit(async () => {
    await createApp(name);
    setName('');
    await onCreated();
  });

  return (
    <form onSubmit={submit} className="space-y-2">
      <div className="flex items-end gap-2">
        <div className="flex-1">
          <Field
            label={t('apps.newName')}
            placeholder="staging"
            required
            maxLength={64}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <Button type="submit" disabled={isSending}>
          <Plus />
          {t('apps.create')}
        </Button>
      </div>
      <FormError>{error}</FormError>
    </form>
  );
}

/** Programs that send telemetry: creating, blocking and deleting them, and their keys. */
export function AppsPanel() {
  const { t } = useTranslation('account');
  const { items: apps, reload, change } = useList(loadApps);
  const [keyFor, setKeyFor] = useState<Account | null>(null);
  const [toDelete, setToDelete] = useState<Account | null>(null);
  const [secret, setSecret] = useState<Secret | null>(null);

  if (!apps) return null;

  return (
    <section className="space-y-6">
      <div>
        <h1 className="text-lg font-semibold">{t('apps.title')}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{t('apps.description')}</p>
      </div>
      <NewAppForm onCreated={reload} />
      {apps.length === 0 && <p className="text-sm text-muted-foreground">{t('apps.none')}</p>}
      {apps.map(({ app, keys }) => (
        <article key={app.id} className="rounded-md border border-border p-4">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="mr-auto flex min-w-0 items-center gap-2 font-medium">
              <span className="truncate">{app.name}</span>
              {app.blocked && <Badge variant="destructive">{t('status.blocked')}</Badge>}
            </h2>
            <Button size="sm" variant="outline" onClick={() => setKeyFor(app)}>
              {t('keys.create')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => change(() => updateAccount(app.id, { blocked: !app.blocked }))}
            >
              {t(app.blocked ? 'actions.unblock' : 'actions.block')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="text-destructive"
              onClick={() => setToDelete(app)}
            >
              {t('actions.delete')}
            </Button>
          </div>
          <KeyList keys={keys} onRevoke={(key) => change(() => revokeKey(key.id))} />
        </article>
      ))}
      {keyFor && (
        <CreateKeyDialog
          owner={keyFor}
          onClose={() => setKeyFor(null)}
          onCreated={(value) => {
            setKeyFor(null);
            setSecret({ title: t('secret.key'), description: t('secret.keyOnce'), value });
            reload();
          }}
        />
      )}
      <SecretDialog secret={secret} onClose={() => setSecret(null)} />
      <ConfirmDialog
        open={toDelete !== null}
        onOpenChange={(open) => !open && setToDelete(null)}
        title={t('actions.deleteNamed', { name: toDelete?.name })}
        description={t('apps.deleteDescription')}
        confirmLabel={t('actions.delete')}
        onConfirm={() => {
          if (toDelete) change(() => deleteAccount(toDelete.id));
          setToDelete(null);
        }}
      />
    </section>
  );
}
