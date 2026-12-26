import { AppWindow, KeyRound, LogOut, UserRound, Users, Lock } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

import { signOut } from '../../lib/accounts';
import { useSession } from '../../session/session-context';

/** Who is signed in, and the pages about accounts. Nothing without users mode. */
export function UserMenu() {
  const { t } = useTranslation('account');
  const { session, refresh } = useSession();
  const navigate = useNavigate();
  const { search } = useLocation();
  const { user } = session;

  if (!user) return null;

  // The account pages go back to the view this menu was opened from.
  const open = (page: string) => () => navigate(`/account/${page}`, { state: { from: search } });

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={t('menu.label')}>
          <UserRound className="h-5 w-5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-w-[calc(100vw-1rem)]">
        <div className="px-2 py-1.5 text-sm">
          <p className="truncate font-medium">{user.name}</p>
          <p className="truncate text-xs text-muted-foreground">
            {user.email} · {t(`roles.${user.role}`)}
          </p>
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={open('keys')}>
          <KeyRound className="mr-2 h-4 w-4" />
          {t('keys.title')}
        </DropdownMenuItem>
        {user.role === 'admin' && (
          <>
            <DropdownMenuItem onClick={open('users')}>
              <Users className="mr-2 h-4 w-4" />
              {t('users.title')}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={open('apps')}>
              <AppWindow className="mr-2 h-4 w-4" />
              {t('apps.title')}
            </DropdownMenuItem>
          </>
        )}
        <DropdownMenuItem onClick={open('password')}>
          <Lock className="mr-2 h-4 w-4" />
          {t('password.menu')}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => signOut().finally(refresh)}>
          <LogOut className="mr-2 h-4 w-4" />
          {t('menu.signOut')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
