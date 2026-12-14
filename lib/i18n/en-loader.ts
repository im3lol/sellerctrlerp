/**
 * The English dictionary as the server (and tests) see it: loaded eagerly, always ready.
 * Browser bundles resolve `#i18n-en` to `en-loader.browser.ts` instead (package.json
 * "imports"), so the ~800KB dictionary never ships to Arabic users — see that file.
 */
import { EN } from "./en";

export { EN };
export const englishReady = (): boolean => true;
export const loadEnglish = (): Promise<void> => Promise.resolve();
