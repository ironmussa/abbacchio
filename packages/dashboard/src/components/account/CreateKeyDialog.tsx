import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

import { createKey, type Account, type KeyPermission } from '../../lib/accounts';
import { Field } from './Field';
import { FormError } from './FormError';
import { useSubmit } from './useSubmit';

const LIFETIMES = ['30', '90', '365', 'never'] as const;

interface CreateKeyDialogProps {
  /** The person or app the key is for. */
  owner: Pick<Account, 'id' | 'name' | 'role' | 'canWrite'>;
  onClose: () => void;
  onCreated: (key: string) => void;
}

/** Asks for the name, permissions and lifetime of a new key. */
export function CreateKeyDialog({ owner, onClose, onCreated }: CreateKeyDialogProps) {
  const { t } = useTranslation('account');
  const isApp = owner.role === 'app';
  const [name, setName] = useState('');
  const [permissions, setPermissions] = useState<KeyPermission[]>(isApp ? ['write'] : ['read']);
  const [lifetime, setLifetime] = useState(isApp ? 'never' : '90');

  const { submit, isSending, error } = useSubmit(async () => {
    const { key } = await createKey({
      name,
      permissions,
      expiresInDays: lifetime === 'never' ? null : Number(lifetime),
      ownerId: owner.id,
    });

    onCreated(key);
  });

  const toggle = (permission: KeyPermission) =>
    setPermissions((current) =>
      current.includes(permission)
        ? current.filter((p) => p !== permission)
        : [...current, permission],
    );

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>{t('keys.create')}</DialogTitle>
            <DialogDescription>
              {isApp ? t('keys.forApp', { name: owner.name }) : t('keys.forYou')}
            </DialogDescription>
          </DialogHeader>
          <Field
            label={t('fields.name')}
            placeholder={t(isApp ? 'keys.appPlaceholder' : 'keys.placeholder')}
            required
            maxLength={64}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          {!isApp && (
            <fieldset className="space-y-2">
              <legend className="mb-1.5 text-sm font-medium">{t('keys.permissions')}</legend>
              {(['read', 'write'] as const).map((permission) => (
                <label key={permission} className="flex items-center gap-2 text-sm">
                  <Checkbox
                    checked={permissions.includes(permission)}
                    disabled={permission === 'write' && !owner.canWrite}
                    onCheckedChange={() => toggle(permission)}
                  />
                  {t(`permissions.${permission}`)}
                </label>
              ))}
            </fieldset>
          )}
          <div className="space-y-1.5">
            <span className="text-sm font-medium">{t('keys.expiry')}</span>
            <Select value={lifetime} onValueChange={setLifetime}>
              <SelectTrigger aria-label={t('keys.expiry')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {LIFETIMES.map((option) => (
                  <SelectItem key={option} value={option}>
                    {t(`lifetimes.${option}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <FormError>{error}</FormError>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button type="button" variant="ghost" onClick={onClose}>
              {t('cancel')}
            </Button>
            <Button type="submit" disabled={isSending || permissions.length === 0}>
              {t('keys.create')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
