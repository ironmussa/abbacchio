import { ArrowLeft } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link, Navigate, NavLink, useLocation, useNavigate, useParams } from 'react-router-dom';
import { toast } from 'sonner';

import { cn } from '@/lib/utils';

import type { SessionUser } from '../../lib/accounts';
import { useSession } from '../../session/session-context';
import { LanguageSwitcher } from '../LanguageSwitcher';
import { AppsPanel } from './AppsPanel';
import { ChangePasswordForm } from './ChangePasswordForm';
import { KeysPanel } from './KeysPanel';
import { UsersPanel } from './UsersPanel';

const ADMIN_PAGES = ['keys', 'users', 'apps', 'password'] as const;
const PERSON_PAGES = ['keys', 'password'] as const;

type Page = (typeof ADMIN_PAGES)[number];

function PasswordPanel({ back }: { back: string }) {
  const { t } = useTranslation('account');
  const navigate = useNavigate();

  return (
    <section className="max-w-sm space-y-4">
      <h1 className="text-lg font-semibold">{t('password.menu')}</h1>
      <p className="text-sm text-muted-foreground">{t('password.closesOthers')}</p>
      <ChangePasswordForm
        onChanged={() => {
          toast.success(t('password.changed'));
          navigate(back);
        }}
      />
    </section>
  );
}

function PageContent({ page, user, back }: { page: Page; user: SessionUser; back: string }) {
  switch (page) {
    case 'keys':
      return <KeysPanel user={user} />;
    case 'users':
      return <UsersPanel ownId={user.id} />;
    case 'apps':
      return <AppsPanel />;
    case 'password':
      return <PasswordPanel back={back} />;
  }
}

/** `/account/:page`: the person's keys and password and, for admins, people and apps. */
export function AccountPage() {
  const { t } = useTranslation('account');
  const { user } = useSession().session;
  const { page } = useParams();
  const { state } = useLocation();

  if (!user) return <Navigate to="/" replace />;

  const pages: readonly Page[] = user.role === 'admin' ? ADMIN_PAGES : PERSON_PAGES;
  const current = pages.find((candidate) => candidate === page);

  if (!current) return <Navigate to="/" replace />;

  const back = `/${state?.from ?? ''}`;

  const titles: Record<Page, string> = {
    keys: t('keys.title'),
    users: t('users.title'),
    apps: t('apps.title'),
    password: t('password.menu'),
  };

  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="flex items-center justify-between border-b border-border px-4 py-2.5">
        <Link
          to={back}
          className="flex items-center gap-2 rounded-md text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          {t('back')}
        </Link>
        <LanguageSwitcher />
      </header>
      <nav
        aria-label={t('menu.label')}
        className="flex gap-1 overflow-x-auto border-b border-border bg-muted/30 px-4 py-1.5"
      >
        {pages.map((name) => (
          <NavLink
            key={name}
            to={`/account/${name}`}
            state={state}
            replace
            className={({ isActive }) =>
              cn(
                'whitespace-nowrap rounded-md px-3 py-1.5 text-sm font-medium transition-colors',
                isActive
                  ? 'bg-background text-foreground shadow-sm ring-1 ring-border/50'
                  : 'text-muted-foreground hover:bg-background/50 hover:text-foreground',
              )
            }
          >
            {titles[name]}
          </NavLink>
        ))}
      </nav>
      <main className="mx-auto max-w-3xl px-4 py-6">
        <PageContent page={current} user={user} back={back} />
      </main>
    </div>
  );
}
