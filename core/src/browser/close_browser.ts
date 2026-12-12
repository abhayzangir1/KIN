import { once } from 'node:events';
import type { Browser } from 'puppeteer-core';
import { terminateOwnedProcessTree } from '../execution/owned_process.js';

export async function closeOwnedBrowser(browser: Pick<Browser, 'close' | 'process'>, timeoutMs = 8000): Promise<void> {
  const child = browser.process();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      browser.close(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Chromium did not close in time.')), timeoutMs);
      }),
    ]);
  } catch (error) {
    if (!child) throw error;
    console.warn('[KIN Browser] Graceful shutdown failed. Terminating the managed process.');
    await terminateOwnedProcessTree(child);
    if (child.exitCode === null && child.signalCode === null) {
      await once(child, 'exit', { signal: AbortSignal.timeout(5000) });
    }
  } finally {
    clearTimeout(timer);
  }
}
