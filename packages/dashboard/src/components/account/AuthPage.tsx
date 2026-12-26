import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { LanguageSwitcher } from '../LanguageSwitcher';

interface AuthPageProps {
  title: string;
  description: string;
  children: ReactNode;
}

/** A centered page with one thing to do, shown instead of the dashboard. */
export function AuthPage({ title, description, children }: AuthPageProps) {
  const { t } = useTranslation();

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <header className="flex items-center justify-between px-4 py-2.5">
        <span className="font-semibold">{t('appName')}</span>
        <LanguageSwitcher />
      </header>
      <main className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center gap-6 px-4 pb-24">
        <div className="space-y-1.5">
          <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
          <p className="text-sm text-muted-foreground">{description}</p>
        </div>
        {children}
      </main>
    </div>
  );
}
