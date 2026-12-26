import { MoreVertical, Plus } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Badge } from '@/components/ui/badge';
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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

import {
  createPerson,
  deleteAccount,
  listAccounts,
  resetPassword,
  updateAccount,
  type Account,
  type Role,
} from '../../lib/accounts';
import { ConfirmDialog } from '../ConfirmDialog';
import { Field } from './Field';
import { FormError } from './FormError';
import { SecretDialog, type Secret } from './SecretDialog';
import { useList } from './useList';
import { useSubmit } from './useSubmit';

const loadPeople = async () => (await listAccounts()).filter((account) => account.role !== 'app');

const toRole = (value: string): Role => (value === 'admin' ? 'admin' : 'reader');

function RoleSelect({ value, onChange }: { value: Role; onChange: (role: Role) => void }) {
  const { t } = useTranslation('account');

  return (
    <Select value={value} onValueChange={(role) => onChange(toRole(role))}>
      <SelectTrigger className="h-8 w-28" aria-label={t('fields.role')}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="reader">{t('roles.reader')}</SelectItem>
        <SelectItem value="admin">{t('roles.admin')}</SelectItem>
      </SelectContent>
    </Select>
  );
}

/** The role, and whether a reader may also send. Admins always may. */
function AccessFields({
  role,
  canWrite,
  onChange,
}: {
  role: Role;
  canWrite: boolean;
  onChange: (changes: { role?: Role; canWrite?: boolean }) => void;
}) {
  const { t } = useTranslation('account');

  return (
    <div className="flex flex-wrap items-center gap-3">
      <RoleSelect value={role} onChange={(next) => onChange({ role: next })} />
      <label className="flex items-center gap-2 text-sm">
        <Checkbox
          checked={canWrite || role === 'admin'}
          disabled={role === 'admin'}
          onCheckedChange={(checked) => onChange({ canWrite: checked === true })}
        />
        {t('permissions.write')}
      </label>
    </div>
  );
}

function NewPersonDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (name: string, temporaryPassword: string) => void;
}) {
  const { t } = useTranslation('account');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');

  const [access, setAccess] = useState<{ role: Role; canWrite: boolean }>({
    role: 'reader',
    canWrite: false,
  });

  const { submit, isSending, error } = useSubmit(async () => {
    const { user, temporaryPassword } = await createPerson({ name, email, ...access });

    onCreated(user.name, temporaryPassword);
  });

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>{t('users.create')}</DialogTitle>
            <DialogDescription>{t('users.createDescription')}</DialogDescription>
          </DialogHeader>
          <Field
            label={t('fields.name')}
            required
            maxLength={64}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <Field
            label={t('fields.email')}
            type="email"
            autoComplete="off"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <AccessFields
            {...access}
            onChange={(changes) => setAccess((current) => ({ ...current, ...changes }))}
          />
          <FormError>{error}</FormError>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button type="button" variant="ghost" onClick={onClose}>
              {t('cancel')}
            </Button>
            <Button type="submit" disabled={isSending}>
              {t('users.create')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The people who can sign in, for admins. */
export function UsersPanel({ ownId }: { ownId: string }) {
  const { t } = useTranslation('account');
  const { items: people, reload, change } = useList(loadPeople);
  const [isCreating, setIsCreating] = useState(false);
  const [toDelete, setToDelete] = useState<Account | null>(null);
  const [secret, setSecret] = useState<Secret | null>(null);

  if (!people) return null;

  const showPassword = (name: string, value: string) =>
    setSecret({
      title: t('secret.password', { name }),
      description: t('secret.passwordOnce'),
      value,
    });

  const reset = (person: Account) =>
    change(async () =>
      showPassword(person.name, (await resetPassword(person.id)).temporaryPassword),
    );

  return (
    <section className="space-y-4">
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-lg font-semibold">{t('users.title')}</h1>
          <Button size="sm" onClick={() => setIsCreating(true)}>
            <Plus />
            {t('users.create')}
          </Button>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">{t('users.description')}</p>
      </div>
      <ul className="divide-y divide-border">
        {people.map((person) => (
          <li key={person.id} className="flex flex-wrap items-center gap-3 py-3">
            <div className="min-w-0 flex-1 basis-48">
              <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                <span className="truncate">{person.name}</span>
                {person.blocked && <Badge variant="destructive">{t('status.blocked')}</Badge>}
                {person.mustChangePassword && (
                  <Badge variant="outline">{t('status.temporary')}</Badge>
                )}
              </p>
              <p className="truncate text-xs text-muted-foreground">{person.email}</p>
            </div>
            <AccessFields
              role={person.role}
              canWrite={person.canWrite}
              onChange={(changes) => change(() => updateAccount(person.id, changes))}
            />
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t('actions.more', { name: person.name })}
                >
                  <MoreVertical />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {person.id !== ownId && (
                  <DropdownMenuItem onClick={() => reset(person)}>
                    {t('actions.resetPassword')}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  onClick={() =>
                    change(() => updateAccount(person.id, { blocked: !person.blocked }))
                  }
                >
                  {t(person.blocked ? 'actions.unblock' : 'actions.block')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="text-destructive focus:text-destructive"
                  onClick={() => setToDelete(person)}
                >
                  {t('actions.delete')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </li>
        ))}
      </ul>
      {isCreating && (
        <NewPersonDialog
          onClose={() => setIsCreating(false)}
          onCreated={(name, password) => {
            setIsCreating(false);
            showPassword(name, password);
            reload();
          }}
        />
      )}
      <SecretDialog secret={secret} onClose={() => setSecret(null)} />
      <ConfirmDialog
        open={toDelete !== null}
        onOpenChange={(open) => !open && setToDelete(null)}
        title={t('actions.deleteNamed', { name: toDelete?.name })}
        description={t('users.deleteDescription')}
        confirmLabel={t('actions.delete')}
        onConfirm={() => {
          if (toDelete) change(() => deleteAccount(toDelete.id));
          setToDelete(null);
        }}
      />
    </section>
  );
}
