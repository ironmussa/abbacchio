import i18n from 'i18next';
import LanguageDetector from 'i18next-browser-languagedetector';
import { initReactI18next } from 'react-i18next';

import enAccount from './locales/en/account.json';
import enCommands from './locales/en/commands.json';
import enCommon from './locales/en/common.json';
import enDialogs from './locales/en/dialogs.json';
import enFilters from './locales/en/filters.json';
import enLogs from './locales/en/logs.json';
import enOnboarding from './locales/en/onboarding.json';
import esAccount from './locales/es/account.json';
import esCommands from './locales/es/commands.json';
import esCommon from './locales/es/common.json';
import esDialogs from './locales/es/dialogs.json';
import esFilters from './locales/es/filters.json';
import esLogs from './locales/es/logs.json';
import esOnboarding from './locales/es/onboarding.json';

export const defaultNS = 'common';

export const resources = {
  en: {
    account: enAccount,
    common: enCommon,
    filters: enFilters,
    logs: enLogs,
    dialogs: enDialogs,
    commands: enCommands,
    onboarding: enOnboarding,
  },
  es: {
    account: esAccount,
    common: esCommon,
    filters: esFilters,
    logs: esLogs,
    dialogs: esDialogs,
    commands: esCommands,
    onboarding: esOnboarding,
  },
} as const;

i18n
  .use(LanguageDetector)
  .use(initReactI18next)
  .init({
    resources,
    fallbackLng: 'en',
    defaultNS,
    interpolation: {
      escapeValue: false,
    },
    detection: {
      order: ['localStorage', 'navigator', 'htmlTag'],
      caches: ['localStorage'],
    },
  });

export default i18n;
